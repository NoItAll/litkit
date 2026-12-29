"""One-shot blind second-reader vs first-reader semantic comparison helper."""
from __future__ import annotations

import json
import queue
from typing import Any

from ...agent import AgentDown, AgentHTTPError, NotSandboxed
from ...model_spec import parse_model_spec
from ...services import knowledge, reviews
from ...services.workspace import escape_prompt_tags, refuse_remote
from .prompt_context import _one_line_prompt_text


class BlindHelperMixin:
    """Mixin implementing semantic comparison of blind second-reader extractions."""

    def compare_blind_with_llm(
        self,
        review_ref: str,
        *,
        model: str | None = None,
    ) -> dict[str, Any]:
        """Compare blind second-reader extractions against first-reader cells (deterministic stance + optional LLM semantic diff)."""
        clean_model = parse_model_spec(model)
        rev = reviews.get_review(self.ws, review_ref)
        if rev["kind"] != "review":
            raise ValueError(f"{rev['slug']} is a manuscript evaluation, not a literature review")

        diffs = reviews.compare_blind(self.ws, rev["id"])
        compared_sources, total_included = reviews.blind_comparison_counts(self.ws, rev["id"])
        eff_model, oc_ok = self._helper_model_and_status(clean_model, check_opencode=True)

        flagged_items = {str(d["item_id"]) for d in diffs if d.get("item_id")}
        blinds = self.ws.db.conn.execute(
            "SELECT b.* FROM blind_extractions b "
            "JOIN review_inclusions ri ON ri.review_id = b.review_id AND ri.source_id = b.source_id "
            "WHERE b.review_id = ? AND ri.decision = 'include' AND ri.owner = 'human' "
            "ORDER BY b.source_id",
            (rev["id"],),
        ).fetchall()

        pairs: list[dict[str, Any]] = []
        max_pairs = 40
        for b in blinds:
            if len(pairs) >= max_pairs:
                break
            try:
                cells = json.loads(b["cells_json"] or "{}")
            except (TypeError, ValueError):
                cells = {}
            if not isinstance(cells, dict):
                continue
            for col, bval in cells.items():
                if len(pairs) >= max_pairs:
                    break
                if isinstance(bval, dict):
                    raw_v = None
                    for k in ("value", "statement", "text"):
                        cand = bval.get(k)
                        if cand is not None and (not isinstance(cand, str) or cand.strip()):
                            raw_v = cand
                            break
                    blind_value = str(raw_v).strip() if raw_v is not None else ""
                    blind_quote = str(bval.get("quote") or "").strip()
                    blind_stance = str(bval.get("stance") or b["stance"] or "").strip()
                elif bval is not None:
                    blind_value = str(bval).strip()
                    blind_quote = ""
                    blind_stance = str(b["stance"] or "").strip()
                else:
                    continue
                if not blind_value:
                    continue
                frows = self.ws.db.conn.execute(
                    "SELECT id, statement, stance, review_col FROM items "
                    "WHERE review_id = ? AND source_id = ? AND review_col = ? AND retracted = 0 AND check_state != 'rejected' "
                    "ORDER BY created_at, id",
                    (rev["id"], b["source_id"], col),
                ).fetchall()
                for fr in frows:
                    if len(pairs) >= max_pairs:
                        break
                    fid = str(fr["id"])
                    if fid in flagged_items:
                        continue
                    first_value = str(fr["statement"] or "").strip()
                    if not first_value or first_value.lower() == blind_value.lower():
                        continue
                    pairs.append({
                        "pair_id": f"p{len(pairs) + 1}",
                        "item_id": fid,
                        "source_id": str(b["source_id"]),
                        "column": str(col),
                        "first_stance": str(fr["stance"] or ""),
                        "blind_stance": blind_stance,
                        "first_value": first_value,
                        "blind_value": blind_value,
                        "blind_quote": blind_quote,
                    })

        llm_used = False
        if oc_ok and pairs:
            pair_lines = [
                f"- pair_id={p['pair_id']} | column={_one_line_prompt_text(p['column'], 80)} | "
                f"first_reader={_one_line_prompt_text(p['first_value'], 360)!r} | "
                f"blind_reader={_one_line_prompt_text(p['blind_value'], 360)!r}"
                for p in pairs
            ]
            prompt = (
                "Compare first-reader and blind second-reader extractions for the same literature review cells.\n"
                "Flag ONLY substantive factual, numerical, directional, or methodological disagreements.\n"
                "IGNORE minor wording differences, synonyms, or formatting variations that convey the same meaning.\n"
                'Return ONLY a JSON object: {"disagreements": [{"pair_id": "p1", "reason": "<1 concise sentence explaining the substantive disagreement>"}]}.\n'
                'Return {"disagreements": []} if all pairs substantially agree.\n\n'
                f"<cell-pairs>\n{escape_prompt_tags(chr(10).join(pair_lines))}\n</cell-pairs>"
            )
            try:
                parsed = self._run_oneshot_json("Compare blind review cells", prompt, model=eff_model, agent="helper")
            except (AgentDown, AgentHTTPError, NotSandboxed, TimeoutError, OSError, queue.Empty, Exception):  # noqa: BLE001
                parsed = None
            if isinstance(parsed, dict) and isinstance(parsed.get("disagreements"), list):
                llm_used = True
                by_pid = {p["pair_id"]: p for p in pairs}
                seen_pids: set[str] = set()
                for entry in parsed["disagreements"]:
                    if not isinstance(entry, dict):
                        continue
                    pid = str(entry.get("pair_id") or "").strip()
                    if not pid or pid not in by_pid or pid in seen_pids:
                        continue
                    seen_pids.add(pid)
                    p = by_pid[pid]
                    if p["item_id"] in flagged_items:
                        continue
                    flagged_items.add(p["item_id"])
                    reason = " ".join(str(entry.get("reason") or "").split())[:400]
                    if reason:
                        try:
                            refuse_remote({"reason": reason}, where="compare_blind_with_llm")
                        except ValueError:
                            reason = "Substantive disagreement between first-reader and blind extraction."
                    else:
                        reason = "Substantive disagreement between first-reader and blind extraction."
                    why = f"blind reader disagreement ({p['column']}): {reason}"
                    existing_obj = self.ws.db.conn.execute(
                        "SELECT 1 FROM item_objections WHERE item_id = ? AND who = 'blind_reader' AND ref = ? AND (settled = 0 OR why = ?) LIMIT 1",
                        (p["item_id"], rev["slug"], why),
                    ).fetchone()
                    if existing_obj is None:
                        knowledge.add_objection(self.ws, p["item_id"], "blind_reader", why, ref=rev["slug"], actor="agent")
                    diffs.append({
                        "item_id": p["item_id"],
                        "source_id": p["source_id"],
                        "column": p["column"],
                        "first": p["first_stance"],
                        "blind": p["blind_stance"],
                        "first_value": p["first_value"],
                        "blind_value": p["blind_value"],
                        "blind_quote": p["blind_quote"],
                        "reason": reason,
                    })

        return {
            "diffs": diffs,
            "compared_sources": compared_sources,
            "total_included": total_included,
            "llm_used": llm_used,
            "model": eff_model if llm_used else None,
        }

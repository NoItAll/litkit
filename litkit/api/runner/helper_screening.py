"""One-shot collection suggestion, collection scanning, and literature review title/abstract screening helpers."""
from __future__ import annotations

import json
import queue
import re
import threading
import uuid
from collections import Counter
from typing import Any

from ...agent import AgentDown, AgentHTTPError, NotSandboxed
from ...db import AuthorityError
from ...model_spec import parse_model_spec
from ...models import now_iso, short_id
from ...services import ingest, proposals, reviews, screening, search, sources
from ...services.workspace import dump_json, escape_prompt_tags, refuse_remote
from .prompt_context import _escape_chat_tags, _one_line_prompt_text

_COL_STOP = frozenset({
    "a", "an", "the", "of", "in", "on", "for", "to", "and", "or", "with", "by", "from", "at", "as", "is", "are",
    "via", "this", "that", "these", "those", "their", "into", "over", "about", "using", "used", "based", "paper",
    "study", "work", "data", "results", "methods", "analysis", "model", "models", "have", "been", "were", "will",
    "which", "approach", "system", "framework", "review", "evaluation", "empirical", "effect", "effects", "towards",
    "toward", "beyond", "under", "between", "through", "across", "within", "new", "large", "small", "multi",
})

_RECALL_CONCEPT_RULES = (
    "- Match by underlying topic, research problem, and concepts — NOT just exact keyword overlap. "
    "Treat synonyms, closely related terms, and adjacent constructs as matches "
    "(e.g., 'collaboration', 'collective work', 'coordination', 'pair programming', or 'human-AI teaming' "
    "for a teamwork collection; 'onboarding', 'training', 'education', 'skill acquisition', or 'mastery' "
    "for a learning collection).\n"
    "- If a collection covers multiple themes (e.g., 'A & B' or a multi-part description), a paper that "
    "substantively addresses any of those themes — or their intersection — is a match; it does not need "
    "to cover every word in the collection name.\n"
)

_CIRCUIT_BREAKER_EXCS = (AgentDown, NotSandboxed, TimeoutError, OSError, queue.Empty)


def _safe_heuristic_collection_reason(
    raw_reason: str,
    matched_terms: list[str] | tuple[str, ...] | None,
    *,
    fallback: str,
    where: str,
) -> str:
    """Return a remote-embed-safe heuristic collection reason, falling back to matched terms or a safe generic string."""
    terms = ", ".join(str(t).strip() for t in (matched_terms or []) if str(t).strip())
    terms_reason = f"Matched terms: {terms}" if terms else ""
    for cand in (
        screening.clamp_sentences(str(raw_reason or ""), max_sentences=2, max_chars=500),
        terms_reason,
        fallback,
        "Matched collection scope.",
    ):
        if not cand:
            continue
        try:
            refuse_remote({"reason": cand}, where=where)
            return cand
        except ValueError:
            continue
    return ""


def _suggest_new_collections_heuristic(
    picked_sources: list[dict[str, Any]],
    *,
    existing_lower: set[str],
    parent_id: str | None = None,
) -> list[dict[str, Any]]:
    """Deterministic offline grouping by shared significant title/summary/venue terms."""
    doc_tokens: dict[str, set[str]] = {}
    term_docs: dict[str, list[str]] = {}
    for s in picked_sources:
        card = s.get("card") if isinstance(s.get("card"), dict) else {}
        blob = " ".join(filter(None, [
            str(s.get("title") or ""),
            str(s.get("venue") or ""),
            str(card.get("summary") or "")[:300],
        ]))
        toks = {
            t for t in re.findall(r"[a-z][a-z0-9-]{2,}", blob.lower())
            if t not in _COL_STOP and not t.isdigit()
        }
        doc_tokens[s["id"]] = toks
        for t in toks:
            term_docs.setdefault(t, []).append(s["id"])

    seen_names = set(existing_lower)
    out: list[dict[str, Any]] = []
    assigned: set[str] = set()

    n_src = len(picked_sources)
    ranked_terms = sorted(
        term_docs.items(),
        key=lambda kv: (len(kv[1]) >= 2, len(kv[1]) < max(3, n_src), len(kv[1]), kv[0]),
        reverse=True,
    )
    for term, sids in ranked_terms:
        if len(out) >= 5:
            break
        if n_src >= 2 and len(sids) < 2:
            continue
        fresh = [sid for sid in sids if sid not in assigned]
        if not fresh and len(sids) < 2:
            continue
        if len(assigned) > 0 and len(fresh) == 0:
            continue
        co: Counter[str] = Counter()
        for sid in sids:
            for t2 in doc_tokens.get(sid, set()):
                if t2 != term:
                    co[t2] += 1
        top_co = [t for t, cnt in co.most_common(3) if cnt >= max(1, len(sids) // 2)][:2]
        cname = " ".join(w.capitalize() for w in ([term] + top_co[:1]))
        if cname.lower() in seen_names:
            cname = f"{term.capitalize()} Studies"
        if cname.lower() in seen_names:
            continue
        seen_names.add(cname.lower())
        assigned.update(sids)
        kw_list = ", ".join([term, *top_co])
        out.append({
            "name": cname,
            "parent_id": parent_id,
            "description": f"Sources focused on {kw_list}.",
            "source_ids": list(dict.fromkeys(sids)),
            "reason": f"Shared theme across {len(sids)} selected source(s): {kw_list}",
        })

    leftover = [s for s in picked_sources if s["id"] not in assigned]
    if leftover and len(out) < 6:
        top_words = Counter(t for s in leftover for t in doc_tokens.get(s["id"], set())).most_common(3)
        base = " ".join(w.capitalize() for w, _ in top_words[:2]) or "Selected Sources"
        cname = base
        idx = 2
        while cname.lower() in seen_names:
            cname = f"{base} {idx}"
            idx += 1
        seen_names.add(cname.lower())
        kw_list = ", ".join(w for w, _ in top_words) or "selected topics"
        out.append({
            "name": cname,
            "parent_id": parent_id,
            "description": f"Sources covering {kw_list}.",
            "source_ids": [s["id"] for s in leftover],
            "reason": f"Grouped remaining {len(leftover)} selected source(s)",
        })
    return out


class ScreeningHelperMixin:
    """Mixin implementing collection suggestion, collection scanning, and review screening."""

    def _collection_examples_by_id(self, *, limit_per_col: int = 5) -> dict[str, list[str]]:
        """Fetch up to `limit_per_col` representative non-manuscript source titles per collection."""
        rows = self.ws.db.conn.execute(
            """SELECT sc.collection_id, s.title
               FROM source_collections sc
               JOIN sources s ON s.id = sc.source_id
               WHERE s.kind != 'manuscript'
               ORDER BY sc.created_at DESC, s.title"""
        ).fetchall()
        out: dict[str, list[str]] = {}
        for r in rows:
            cid = str(r["collection_id"])
            title = " ".join(str(r["title"] or "").split())
            if not title:
                continue
            bucket = out.setdefault(cid, [])
            if len(bucket) < limit_per_col:
                bucket.append(title[:140])
        return out

    def _source_title_abstract_block(
        self,
        src: dict[str, Any],
        *,
        include_assigned: bool = False,
    ) -> tuple[str, str, bool]:
        """Build a tag-escaped prompt block containing ONLY title and abstract (plus already_assigned when needed)."""
        abs_info = screening.get_source_abstract(self.ws, src["id"], cap=2500)
        abstract_text = str(abs_info.get("text") or "")
        is_abstract = bool(abs_info.get("is_abstract"))
        lines = [f"title: {_one_line_prompt_text(src['title'])}"]
        if include_assigned:
            current_cols = sorted(src.get("collections") or [])
            lines.append(f"already_assigned: {_one_line_prompt_text(', '.join(current_cols) or '(none)')}")
        label = "abstract" if is_abstract else "opening_excerpt"
        lines.append(f"{label}:\n{_escape_chat_tags(abstract_text)}")
        return "\n".join(lines), abstract_text, is_abstract

    @staticmethod
    def _resolve_collection_row(raw_name: str, all_cols: list[dict[str, Any]]) -> dict[str, Any] | None:
        """Resolve an LLM-returned collection name/path/id tolerating quotes, spacing, casing, and escaped entities."""
        cname = str(raw_name or "").strip()
        if not cname:
            return None
        cname = cname.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
        while len(cname) >= 2 and cname[0] == cname[-1] and cname[0] in ("'", '"', "`"):
            cname = cname[1:-1].strip()
        if not cname:
            return None
        for key in ("name", "path", "id"):
            for col in all_cols:
                if col.get(key) == cname:
                    return col
        norm = " ".join(cname.split()).lower()
        norm_slash = re.sub(r"\s*/\s*", " / ", norm)
        for col in all_cols:
            if " ".join(str(col.get("name") or "").split()).lower() == norm:
                return col
            col_path_norm = re.sub(r"\s*/\s*", " / ", " ".join(str(col.get("path") or "").split()).lower())
            if col_path_norm == norm_slash or str(col.get("id") or "").lower() == norm:
                return col
        if "/" in norm_slash:
            leaf = norm_slash.split("/")[-1].strip()
            leaf_hits = [c for c in all_cols if " ".join(str(c.get("name") or "").split()).lower() == leaf]
            if len(leaf_hits) == 1:
                return leaf_hits[0]
        return None

    def _track_local_job_session(self, job_id: str | None, oc_sid: str | None) -> None:
        if not job_id:
            return
        with self._state_lock:
            if oc_sid:
                self._local_job_sessions[job_id] = oc_sid
            else:
                self._local_job_sessions.pop(job_id, None)

    def _publish_collection_job_progress(
        self,
        job_id: str | None,
        *,
        current: int,
        total: int,
        matched: int,
        message: str,
        collection_id: str | None = None,
        collection_name: str | None = None,
    ) -> None:
        if not job_id:
            return
        ev: dict[str, Any] = {
            "t": "progress",
            "current": current,
            "total": total,
            "matched": matched,
            "message": message,
        }
        if collection_id:
            ev["collection_id"] = collection_id
        if collection_name:
            ev["collection_name"] = collection_name
        self.bus.publish({"t": "job_event", "job_id": job_id, "event": ev})

    def _finalize_local_job(self, job_id: str, cmd: str, status: str, output_md: str) -> str:
        with self._state_lock:
            self._local_job_sessions.pop(job_id, None)
            was_stopped = job_id in self._stopped_jobs
            self._stopped_jobs.discard(job_id)
        if was_stopped:
            status = "stopped"
        already_stopped_in_db = False
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            cur = tx.fetch_one("jobs", {"id": job_id})
            if cur is not None and cur["status"] == "stopped":
                status = "stopped"
                already_stopped_in_db = True
            tx.update_row(
                "jobs",
                {"id": job_id},
                {"status": status, "ended_at": now_iso(), "output_md": output_md},
            )
        with self._state_lock:
            self._stopped_jobs.discard(job_id)
        if status == "error":
            ev_payload: dict[str, Any] = {"t": "error", "message": (output_md or "Error").splitlines()[0][:200]}
        else:
            ev_payload = {"t": "done" if status == "done" else "stopped"}
        self.bus.publish({"t": "job_event", "job_id": job_id, "event": ev_payload})
        if not already_stopped_in_db:
            pub_ev: dict[str, Any] = {"t": "job", "id": job_id, "status": status, "cmd": cmd}
            if status == "error" and output_md:
                pub_ev["error"] = output_md.splitlines()[0][:200]
            self.bus.publish(pub_ev)
        return status

    def _find_running_collection_job(self, match_key: str, *, conn: Any = None) -> dict[str, Any] | None:
        db_conn = conn if conn is not None else self.ws.db.conn
        rows = db_conn.execute(
            "SELECT * FROM jobs WHERE cmd = 'assign-collections' AND status = 'running' ORDER BY started_at DESC"
        ).fetchall()
        for r in rows:
            d = dict(r)
            try:
                tools = json.loads(d.get("tools_json") or "[]")
            except (TypeError, ValueError):
                tools = []
            if isinstance(tools, list):
                for entry in tools:
                    if isinstance(entry, dict) and entry.get("match_key") == match_key:
                        d["tools"] = tools
                        d["total"] = int(entry.get("total") or 0)
                        return d
        return None

    def _resolve_non_manuscript_source_ids(self, refs: list[str]) -> list[str]:
        out: list[str] = []
        seen: set[str] = set()
        for raw in refs:
            clean = str(raw or "").strip()
            if not clean:
                continue
            try:
                src = sources.get_source(self.ws, clean)
            except LookupError:
                continue
            if src["kind"] == "manuscript":
                continue
            sid = str(src["id"])
            if sid not in seen:
                seen.add(sid)
                out.append(sid)
        return out

    def start_suggest_collections_job(
        self,
        source_ids: list[str],
        *,
        model: str | None = None,
    ) -> dict[str, Any]:
        """Start a tracked background job on Desk matching selected sources to existing collections."""
        all_cols = sources.list_collections(self.ws)
        if not all_cols:
            raise ValueError("No collections exist yet.")
        clean_ids = self._resolve_non_manuscript_source_ids(source_ids)
        if not clean_ids:
            raise ValueError("Select at least one non-manuscript source to match to collections.")
        match_key = f"suggest:{','.join(sorted(clean_ids))}"
        eff_model, _ = self._helper_model_and_status(model, check_opencode=False)
        total = len(clean_ids)
        args_text = f"Match {total} {'source' if total == 1 else 'sources'} to collections"
        ts = now_iso()
        jid = short_id("job", {"cmd": "assign-collections", "match_key": match_key, "ts": ts, "nonce": uuid.uuid4().hex})
        job_sid = f"coljob-{jid}"
        meta = [{"kind": "suggest_collections", "match_key": match_key, "total": total}]
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            existing = self._find_running_collection_job(match_key, conn=tx.conn)
            if existing is not None:
                return {**existing, "already_running": True, "message": "Already running"}
            row = tx.insert_row(
                "jobs",
                {
                    "id": jid,
                    "cmd": "assign-collections",
                    "args_text": args_text,
                    "status": "running",
                    "session_id": job_sid,
                    "model": eff_model or "heuristic",
                    "started_at": ts,
                    "ended_at": None,
                    "output_md": "",
                    "tools_json": dump_json(meta),
                },
                {"id": jid},
            )
        self.bus.publish({"t": "job", "id": jid, "status": "running", "cmd": "assign-collections"})

        def _worker() -> None:
            try:
                res = self.suggest_collections_batch(
                    clean_ids,
                    model=model,
                    job_id=jid,
                    session_id=job_sid,
                )
                stopped = self._is_job_stopped(jid)
                created_cnt = len(res.get("created") or [])
                out_md = (
                    f"Stopped after matching {created_cnt} collection suggestion(s)."
                    if stopped
                    else f"Queued {created_cnt} collection suggestion(s) on Desk across {total} source(s)."
                )
                self._finalize_local_job(jid, "assign-collections", "stopped" if stopped else "done", out_md)
            except Exception as e:  # noqa: BLE001
                stopped = self._is_job_stopped(jid)
                self._finalize_local_job(
                    jid,
                    "assign-collections",
                    "stopped" if stopped else "error",
                    "Stopped." if stopped else str(e),
                )

        threading.Thread(target=_worker, name=f"litkit-coljob-{jid}", daemon=True).start()
        return {**row, "tools": meta, "total": total}

    def start_scan_collection_job(
        self,
        collection_ref: str,
        *,
        source_ids: list[str] | None = None,
        model: str | None = None,
    ) -> dict[str, Any]:
        """Start a tracked background job on Desk scanning library sources for a specific collection."""
        col = sources.get_collection_detail(self.ws, collection_ref, include_subcollections=True)
        member_ids = {str(s["id"]) for s in (col.get("sources") or []) if s.get("id")}
        if source_ids is None:
            candidate_refs = [
                str(s["id"])
                for s in sources.list_sources(self.ws, include_manuscripts=False)
                if str(s["id"]) not in member_ids
            ]
            if not candidate_refs:
                raise ValueError(f"All library sources are already in {col['name']}.")
            match_key = f"scan:{col['id']}:all"
        else:
            candidate_refs = [
                sid for sid in self._resolve_non_manuscript_source_ids(source_ids) if sid not in member_ids
            ]
            if not candidate_refs:
                raise ValueError(f"No eligible non-member sources to scan for {col['name']}.")
            match_key = f"scan:{col['id']}:{short_id('s', sorted(candidate_refs))}"
        eff_model, _ = self._helper_model_and_status(model, check_opencode=False)
        total = len(candidate_refs)
        args_text = f"Scan “{col['name']}” ({total} {'source' if total == 1 else 'sources'})"
        ts = now_iso()
        jid = short_id("job", {"cmd": "assign-collections", "match_key": match_key, "ts": ts, "nonce": uuid.uuid4().hex})
        job_sid = f"coljob-{jid}"
        meta = [{
            "kind": "scan_collection",
            "match_key": match_key,
            "collection_id": col["id"],
            "collection_name": col["name"],
            "total": total,
        }]
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            existing = self._find_running_collection_job(match_key, conn=tx.conn)
            if existing is not None:
                return {**existing, "already_running": True, "message": "Already running"}
            row = tx.insert_row(
                "jobs",
                {
                    "id": jid,
                    "cmd": "assign-collections",
                    "args_text": args_text,
                    "status": "running",
                    "session_id": job_sid,
                    "model": eff_model or "heuristic",
                    "started_at": ts,
                    "ended_at": None,
                    "output_md": "",
                    "tools_json": dump_json(meta),
                },
                {"id": jid},
            )
        self.bus.publish({"t": "job", "id": jid, "status": "running", "cmd": "assign-collections"})

        def _worker() -> None:
            try:
                res = self.scan_collection_sources(
                    col["id"],
                    source_ids=candidate_refs,
                    model=model,
                    job_id=jid,
                    session_id=job_sid,
                )
                stopped = self._is_job_stopped(jid)
                matched_cnt = int(res.get("matched") or 0)
                scanned_cnt = int(res.get("scanned") or 0)
                out_md = (
                    f"Stopped after scanning {scanned_cnt} of {total} source(s) for “{col['name']}” ({matched_cnt} matched)."
                    if stopped
                    else f"Scanned {scanned_cnt} source(s) for “{col['name']}”; queued {matched_cnt} suggestion(s) on Desk."
                )
                self._finalize_local_job(jid, "assign-collections", "stopped" if stopped else "done", out_md)
            except Exception as e:  # noqa: BLE001
                stopped = self._is_job_stopped(jid)
                self._finalize_local_job(
                    jid,
                    "assign-collections",
                    "stopped" if stopped else "error",
                    "Stopped." if stopped else str(e),
                )

        threading.Thread(target=_worker, name=f"litkit-coljob-{jid}", daemon=True).start()
        return {
            **row,
            "tools": meta,
            "collection_id": col["id"],
            "collection_name": col["name"],
            "total": total,
        }

    def suggest_collections_batch(
        self,
        source_ids: list[str],
        *,
        model: str | None = None,
        job_id: str | None = None,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        """Find suiting collections for one or more papers and create one Desk proposal per paper."""
        all_cols = sources.list_collections(self.ws)
        if not all_cols:
            return {"created": [], "skipped": list(source_ids), "method": "none", "message": "No collections exist yet."}

        examples_by_col = self._collection_examples_by_id(limit_per_col=5)
        eff_model, oc_ok = self._helper_model_and_status(model)

        created: list[dict[str, Any]] = []
        skipped: list[str] = []
        used_method = "heuristic"

        col_catalog_lines: list[str] = []
        for c in all_cols:
            desc = _one_line_prompt_text(c.get("description") or "No description", 300)
            line = (
                f"- Name: {_one_line_prompt_text(c['name'], 120)} | "
                f"Path: {_one_line_prompt_text(c['path'], 200)} | "
                f"Description: {desc}"
            )
            ex = examples_by_col.get(c["id"]) or []
            if ex:
                line += f" | Example papers: {'; '.join(_one_line_prompt_text(t, 120) for t in ex)}"
            col_catalog_lines.append(line)
        col_catalog = "\n".join(col_catalog_lines)

        unique_refs = list(dict.fromkeys(str(s or "").strip() for s in source_ids if str(s or "").strip()))
        total_refs = len(unique_refs)
        for idx, raw_ref in enumerate(unique_refs, start=1):
            if job_id and self._is_job_stopped(job_id):
                break
            self._publish_collection_job_progress(
                job_id,
                current=idx,
                total=total_refs,
                matched=len(created),
                message=f"Matching {idx}/{total_refs}" + (f" ({len(created)} matched)" if created else "") + "…",
            )
            try:
                src = sources.get_source(self.ws, raw_ref)
            except LookupError:
                skipped.append(raw_ref)
                continue
            if src["kind"] == "manuscript":
                skipped.append(src["id"])
                continue

            current_cols = set(src.get("collections") or [])
            picks: list[str] = []
            reasons_map: dict[str, str] = {}
            score: float | None = None
            paper_method = "heuristic"

            if oc_ok:
                try:
                    paper_block, _, _ = self._source_title_abstract_block(src, include_assigned=True)
                    prompt = (
                        "You are screening a paper for inclusion in existing research collections based on its title and abstract. "
                        "Your suggestions go to a human review queue where the user can approve or dismiss each one.\n"
                        "Rules:\n"
                        "- Base your decision strictly on the paper's title and abstract.\n"
                        "- Choose ONLY from the listed existing collections that are NOT already assigned.\n"
                        f"{_RECALL_CONCEPT_RULES}"
                        "- When in doubt, include the collection: prefer recall over strict filtering so relevant or borderline "
                        "matches are not missed; return an empty list only when none are relevant.\n"
                        "- Prefer specific sub-collections when appropriate; return at most 4 collections.\n"
                        "- For each suggested collection, write an explanation of 1 sentence (MAXIMUM 2 sentences) explaining why "
                        "the paper is relevant. Use verbatim wording copied directly from the abstract whenever possible.\n"
                        "- Copy each collection's exact Name as listed (without extra quotes).\n"
                        'Return ONLY a JSON object: {"suggestions": [{"name": "<exact collection Name>", "reason": "<1 sentence (max 2 sentences), verbatim from the abstract whenever possible>"}]}.\n\n'
                        f"<collections>\n{escape_prompt_tags(col_catalog)}\n</collections>\n\n"
                        f"<paper>\n{paper_block}\n</paper>"
                    )
                    parsed = self._run_oneshot_json(
                        f"suggest-cols {src['slug']}",
                        prompt,
                        model=eff_model,
                        on_session_created=(lambda oc_sid: self._track_local_job_session(job_id, oc_sid)) if job_id else None,
                        on_session_finished=(lambda _oc_sid: self._track_local_job_session(job_id, None)) if job_id else None,
                        is_cancelled=(lambda: self._is_job_stopped(job_id)) if job_id else None,
                    )
                    if job_id and self._is_job_stopped(job_id):
                        break
                    raw_sugs = parsed.get("suggestions") if isinstance(parsed, dict) else None
                    if isinstance(raw_sugs, list):
                        for item in raw_sugs[:5]:
                            if isinstance(item, dict):
                                cname = str(item.get("name") or "").strip()
                                rtxt = screening.clamp_sentences(str(item.get("reason") or ""), max_sentences=2, max_chars=500)
                            elif isinstance(item, str):
                                cname = item.strip()
                                rtxt = ""
                            else:
                                continue
                            col_row = self._resolve_collection_row(cname, all_cols)
                            if not col_row or col_row["name"] in current_cols or col_row["name"] in picks:
                                continue
                            try:
                                refuse_remote({"name": col_row["name"], "reason": rtxt}, where="suggest_collections_batch")
                            except ValueError:
                                continue
                            picks.append(col_row["name"])
                            if rtxt:
                                reasons_map[col_row["name"]] = rtxt
                        paper_method = "opencode"
                        used_method = "opencode"
                except _CIRCUIT_BREAKER_EXCS:
                    oc_ok = False
                    picks = []
                    reasons_map = {}
                except (AgentHTTPError, Exception):  # noqa: BLE001
                    picks = []
                    reasons_map = {}

            if job_id and self._is_job_stopped(job_id):
                break

            if not picks and paper_method != "opencode":
                heur = sources.suggest_collections(self.ws, src["id"])
                for h in heur[:4]:
                    if h["name"] in current_cols:
                        continue
                    try:
                        refuse_remote({"name": h["name"]}, where="suggest_collections_batch")
                    except ValueError:
                        continue
                    picks.append(h["name"])
                    if score is None:
                        score = float(h.get("score") or 0.0)
                    h_reason = _safe_heuristic_collection_reason(
                        str(h.get("reason") or ""),
                        h.get("matched_terms"),
                        fallback=f"Related to {h['name']}",
                        where="suggest_collections_batch",
                    )
                    if h_reason:
                        reasons_map[h["name"]] = h_reason

            if not picks:
                skipped.append(src["id"])
                continue
            if job_id and self._is_job_stopped(job_id):
                break

            summary_reason = "; ".join(f"{c}: {reasons_map[c]}" if c in reasons_map else c for c in picks)[:1000]
            try:
                refuse_remote({"reason": summary_reason}, where="suggest_collections_batch")
            except ValueError:
                summary_reason = ", ".join(picks)[:1000]
                try:
                    refuse_remote({"reason": summary_reason}, where="suggest_collections_batch")
                except ValueError:
                    summary_reason = "Suggested collections"
            try:
                prop = proposals.upsert_collection_proposal(
                    self.ws,
                    src["id"],
                    add=picks,
                    reasons=reasons_map,
                    reason=summary_reason,
                    score=score,
                    actor="agent",
                    model=eff_model if paper_method == "opencode" else "heuristic",
                    session_id=session_id,
                    skip_dismissed=True,
                )
            except LookupError:
                skipped.append(src["id"])
                continue
            if prop.get("already_dismissed"):
                skipped.append(src["id"])
                continue
            created.append(prop)
            self._publish_collection_job_progress(
                job_id,
                current=idx,
                total=total_refs,
                matched=len(created),
                message=f"Matching {idx}/{total_refs} ({len(created)} matched)…",
            )

        return {"created": created, "skipped": skipped, "method": used_method}

    def scan_collection_sources(
        self,
        collection_ref: str,
        *,
        source_ids: list[str] | None = None,
        model: str | None = None,
        job_id: str | None = None,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        """Screen existing non-member sources for whether they should be included in a specific collection."""
        col = sources.get_collection_detail(self.ws, collection_ref, include_subcollections=True)
        member_ids = {str(s["id"]) for s in (col.get("sources") or []) if s.get("id")}
        example_titles = [
            " ".join(str(s.get("title") or "").split())[:140]
            for s in (col.get("sources") or [])[:10]
            if str(s.get("title") or "").strip()
        ]
        child_lines = [
            f"- {_one_line_prompt_text(ch['name'], 120)}: {_one_line_prompt_text(ch.get('description') or 'No description', 240)}"
            for ch in (col.get("children") or [])
        ]

        if source_ids is None:
            candidate_refs = [
                str(s["id"])
                for s in sources.list_sources(self.ws, include_manuscripts=False)
                if str(s["id"]) not in member_ids
            ]
        else:
            candidate_refs = list(dict.fromkeys(str(s or "").strip() for s in source_ids if str(s or "").strip()))

        eff_model, oc_ok = self._helper_model_and_status(model)

        col_lines = [
            f"name: {_one_line_prompt_text(col['name'])}",
            f"path: {_one_line_prompt_text(col['path'])}",
            f"description: {_one_line_prompt_text(col.get('description') or '(no description)', 800)}",
        ]
        if child_lines:
            col_lines.append("sub_collections:\n" + escape_prompt_tags("\n".join(child_lines)))
        if example_titles:
            col_lines.append(
                "example_existing_papers:\n"
                + escape_prompt_tags("\n".join(f"- {t}" for t in example_titles))
            )
        col_block = "\n".join(col_lines)

        created: list[dict[str, Any]] = []
        skipped: list[str] = []
        scanned = 0
        used_method = "heuristic"

        total_refs = len(candidate_refs)
        for idx, raw_ref in enumerate(candidate_refs, start=1):
            if job_id and self._is_job_stopped(job_id):
                break
            self._publish_collection_job_progress(
                job_id,
                current=idx,
                total=total_refs,
                matched=len(created),
                collection_id=col["id"],
                collection_name=col["name"],
                message=f"Scanning {idx}/{total_refs}" + (f" ({len(created)} matched)" if created else "") + "…",
            )
            try:
                src = sources.get_source(self.ws, raw_ref)
            except LookupError:
                skipped.append(raw_ref)
                continue
            if src["kind"] == "manuscript" or src["id"] in member_ids:
                skipped.append(src["id"])
                continue
            scanned += 1
            include = False
            reason_txt = ""
            score: float | None = None
            paper_method = "heuristic"

            if oc_ok:
                try:
                    paper_block, _, _ = self._source_title_abstract_block(src, include_assigned=False)
                    prompt = (
                        "You are screening whether the paper below should be suggested for inclusion in a specific research collection "
                        "based on its title and abstract. Your suggestion goes to a human review queue where the user can approve or dismiss it.\n"
                        "Rules:\n"
                        "- Base your decision strictly on the paper's title and abstract.\n"
                        "- Papers may belong to multiple collections; evaluate this paper solely on whether it fits this collection.\n"
                        f"{_RECALL_CONCEPT_RULES}"
                        "- When in doubt, include it: set include=true whenever the paper clearly or plausibly relates to the "
                        "collection's scope or is borderline; set include=false only when the title and abstract clearly show it is unrelated.\n"
                        "- Write 'reason' as 1 sentence (MAXIMUM 2 sentences) explaining why the paper is relevant. "
                        "Use verbatim wording copied directly from the abstract whenever possible.\n"
                        'Return ONLY a JSON object: {"include": true or false, "reason": "<1 sentence (max 2 sentences), verbatim from the abstract whenever possible>"}.\n\n'
                        f"<collection>\n{col_block}\n</collection>\n\n"
                        f"<paper>\n{paper_block}\n</paper>"
                    )
                    parsed = self._run_oneshot_json(
                        f"scan-col {src['slug']}",
                        prompt,
                        model=eff_model,
                        on_session_created=(lambda oc_sid: self._track_local_job_session(job_id, oc_sid)) if job_id else None,
                        on_session_finished=(lambda _oc_sid: self._track_local_job_session(job_id, None)) if job_id else None,
                        is_cancelled=(lambda: self._is_job_stopped(job_id)) if job_id else None,
                    )
                    if job_id and self._is_job_stopped(job_id):
                        break
                    if isinstance(parsed, dict):
                        raw_inc = parsed.get("include")
                        if isinstance(raw_inc, bool):
                            include = raw_inc
                            reason_txt = screening.clamp_sentences(str(parsed.get("reason") or ""), max_sentences=2, max_chars=500)
                            paper_method = "opencode"
                            used_method = "opencode"
                        elif isinstance(raw_inc, str) and raw_inc.strip().lower() in ("true", "yes", "false", "no"):
                            include = raw_inc.strip().lower() in ("true", "yes")
                            reason_txt = screening.clamp_sentences(str(parsed.get("reason") or ""), max_sentences=2, max_chars=500)
                            paper_method = "opencode"
                            used_method = "opencode"
                        elif isinstance(parsed.get("suggestions"), list):
                            for item in parsed["suggestions"]:
                                if isinstance(item, dict):
                                    cname = str(item.get("name") or "")
                                    rtxt = screening.clamp_sentences(str(item.get("reason") or ""), max_sentences=2, max_chars=500)
                                elif isinstance(item, str):
                                    cname = item
                                    rtxt = ""
                                else:
                                    continue
                                hit = self._resolve_collection_row(cname, [col])
                                if hit is not None:
                                    include = True
                                    reason_txt = rtxt
                                    break
                            paper_method = "opencode"
                            used_method = "opencode"
                    if include:
                        try:
                            refuse_remote({"name": col["name"], "reason": reason_txt}, where="scan_collection_sources")
                        except ValueError:
                            include = False
                            reason_txt = ""
                except _CIRCUIT_BREAKER_EXCS:
                    oc_ok = False
                    include = False
                    reason_txt = ""
                except (AgentHTTPError, Exception):  # noqa: BLE001
                    include = False
                    reason_txt = ""

            if job_id and self._is_job_stopped(job_id):
                break

            if not include and paper_method != "opencode":
                heur = sources.suggest_collections(self.ws, src["id"], limit=None)
                match = next((h for h in heur if h["id"] == col["id"] or h["name"] == col["name"]), None)
                if match is not None:
                    try:
                        refuse_remote({"name": col["name"]}, where="scan_collection_sources")
                    except ValueError:
                        match = None
                if match is not None:
                    include = True
                    reason_txt = _safe_heuristic_collection_reason(
                        str(match.get("reason") or ""),
                        match.get("matched_terms"),
                        fallback=f"Related to {col['name']}",
                        where="scan_collection_sources",
                    )
                    score = float(match.get("score") or 0.0)

            if not include:
                skipped.append(src["id"])
                continue
            if job_id and self._is_job_stopped(job_id):
                break

            reasons_map = {col["name"]: reason_txt} if reason_txt else {}
            summary_reason = f"{col['name']}: {reason_txt}"[:1000] if reason_txt else col["name"]
            try:
                refuse_remote({"reason": summary_reason}, where="scan_collection_sources")
            except ValueError:
                summary_reason = "Suggested collection"
            try:
                prop = proposals.upsert_collection_proposal(
                    self.ws,
                    src["id"],
                    add=[col["name"]],
                    reasons=reasons_map,
                    reason=summary_reason,
                    score=score,
                    actor="agent",
                    model=eff_model if paper_method == "opencode" else "heuristic",
                    session_id=session_id,
                    merge=True,
                    skip_dismissed=True,
                )
            except LookupError:
                skipped.append(src["id"])
                continue
            if prop.get("already_dismissed"):
                skipped.append(src["id"])
                continue
            created.append(prop)
            self._publish_collection_job_progress(
                job_id,
                current=idx,
                total=total_refs,
                matched=len(created),
                collection_id=col["id"],
                collection_name=col["name"],
                message=f"Scanning {idx}/{total_refs} ({len(created)} matched)…",
            )

        return {
            "collection_id": col["id"],
            "collection_name": col["name"],
            "scanned": scanned,
            "matched": len(created),
            "created": created,
            "skipped": skipped,
            "method": used_method,
        }

    def screen_review_sources(
        self,
        review_ref: str,
        *,
        source_ids: list[str] | None = None,
        model: str | None = None,
        force: bool = False,
    ) -> dict[str, Any]:
        """Screen candidate non-manuscript sources for a literature review using title and abstract."""
        clean_model = parse_model_spec(model)
        rev = reviews.get_review(self.ws, review_ref)
        if rev["kind"] != "review":
            raise ValueError(f"{rev['slug']} is a manuscript evaluation, not a literature review")

        existing_inclusions = {
            str(r["source_id"]): dict(r)
            for r in self.ws.db.conn.execute(
                "SELECT * FROM review_inclusions WHERE review_id = ?",
                (rev["id"],),
            ).fetchall()
        }
        human_decided_ids = {
            sid
            for sid, row in existing_inclusions.items()
            if row["owner"] == "human" and row["decision"] in ("include", "exclude")
        }
        already_screened = set(human_decided_ids) | {
            sid
            for sid, row in existing_inclusions.items()
            if row["owner"] == "agent" and row["decision"] in ("include", "exclude")
        }
        open_prop_rows = self.ws.db.conn.execute(
            "SELECT target_id FROM proposals WHERE status = 'open' AND kind = 'inclusion' AND target_type IN ('review_inclusion', 'inclusion')",
        ).fetchall()
        for pr in open_prop_rows:
            tid = str(pr["target_id"] or "")
            if ":" in tid:
                rid_part, sid_part = tid.split(":", 1)
                if rid_part in (rev["id"], rev["slug"]):
                    already_screened.add(sid_part)

        if source_ids is None:
            rev_scope = rev.get("scope")
            scoped_ids: set[str] | None = None
            if isinstance(rev_scope, dict) and rev_scope:
                resolved_scope = search.resolve_scope(self.ws, rev_scope)
                if resolved_scope is not None:
                    scoped_ids = set(resolved_scope)
            if scoped_ids is not None and not scoped_ids:
                candidate_refs: list[str] = []
            else:
                candidate_refs = [
                    str(s["id"])
                    for s in sources.list_sources(self.ws, include_manuscripts=False)
                    if (scoped_ids is None or str(s["id"]) in scoped_ids)
                    and (force or (str(s["id"]) not in already_screened and str(s["slug"]) not in already_screened))
                ]
        else:
            candidate_refs = list(dict.fromkeys(str(s or "").strip() for s in source_ids if str(s or "").strip()))

        eff_model, oc_ok = self._helper_model_and_status(clean_model)

        raw_questions = [str(q).strip() for q in (rev.get("questions") or []) if str(q).strip()]
        questions: list[str] = []
        if raw_questions:
            q_map = {
                str(r["id"]): str(r["statement"] or "").strip()
                for r in self.ws.db.conn.execute(
                    "SELECT id, statement FROM items WHERE id IN (SELECT value FROM json_each(?))",
                    (json.dumps(raw_questions),),
                ).fetchall()
            }
            for q in raw_questions:
                resolved_q = q_map.get(q) or q
                if resolved_q:
                    questions.append(resolved_q)
        criteria = rev.get("criteria") if isinstance(rev.get("criteria"), dict) else {}
        inc_criteria = [str(c).strip() for c in (criteria.get("include") or []) if str(c).strip()]
        exc_criteria = [str(c).strip() for c in (criteria.get("exclude") or []) if str(c).strip()]

        rev_lines = [f"title: {_one_line_prompt_text(rev['title'], 240)}"]
        if questions:
            rev_lines.append("research_questions:\n" + escape_prompt_tags("\n".join(f"- {q}" for q in questions)))
        if inc_criteria:
            rev_lines.append("include_if:\n" + escape_prompt_tags("\n".join(f"- {c}" for c in inc_criteria)))
        if exc_criteria:
            rev_lines.append("exclude_if:\n" + escape_prompt_tags("\n".join(f"- {c}" for c in exc_criteria)))
        rev_block = "\n".join(rev_lines)

        target_tokens = screening.screening_tokens(" ".join([rev["title"], *questions, *inc_criteria]))
        exclude_tokens = screening.screening_tokens(" ".join(exc_criteria))

        results: list[dict[str, Any]] = []
        skipped: list[str] = []
        scanned = 0
        included_cnt = 0
        excluded_cnt = 0
        used_method = "heuristic"

        def _live_inclusion(source_id: str) -> dict[str, Any] | None:
            row = self.ws.db.conn.execute(
                "SELECT * FROM review_inclusions WHERE review_id = ? AND source_id = ?",
                (rev["id"], source_id),
            ).fetchone()
            return dict(row) if row is not None else None

        for raw_ref in candidate_refs:
            try:
                src = sources.get_source(self.ws, raw_ref)
            except LookupError:
                skipped.append(raw_ref)
                continue
            if src["kind"] == "manuscript":
                skipped.append(src["id"])
                continue
            live_inc = _live_inclusion(src["id"])
            if live_inc is not None and live_inc["owner"] == "human" and live_inc["decision"] in ("include", "exclude"):
                skipped.append(src["id"])
                continue
            if not force and (src["id"] in already_screened or src["slug"] in already_screened):
                skipped.append(src["id"])
                continue

            scanned += 1
            if oc_ok and src["kind"] == "paper":
                abs_row = self.ws.db.conn.execute(
                    "SELECT abstract_status FROM sources WHERE id = ?",
                    (src["id"],),
                ).fetchone()
                abs_st = str(abs_row["abstract_status"] or "") if abs_row is not None else ""
                if abs_row is not None and (not abs_st or (force and abs_st == "none")):
                    if not screening.get_source_abstract(self.ws, src["id"], allow_fallback=False)["is_abstract"]:
                        self.extract_source_abstract_llm(
                            src, model=eff_model, oc_ok=True, force=(force and abs_st == "none")
                        )
            paper_block, abstract_text, has_real_abstract = self._source_title_abstract_block(src, include_assigned=False)
            decision = ""
            reason_txt = ""
            paper_method = "heuristic"
            rejected_remote = False

            if oc_ok:
                try:
                    prompt = (
                        "You are performing title-and-abstract screening for a literature review. "
                        "Your proposed decision goes to the human reviewer for confirmation.\n"
                        "Rules:\n"
                        "- Base your decision strictly on the paper's title and abstract against the review's research questions and criteria.\n"
                        "- When in doubt, choose \"include\": prefer high recall so borderline or plausible papers are not missed. "
                        "Choose \"exclude\" only when the title and abstract clearly show the paper is out of scope or meets an exclusion criterion.\n"
                        "- Write 'reason' as 1 sentence (MAXIMUM 2 sentences) explaining why the paper is relevant (if included) or why it is excluded. "
                        "Use verbatim wording copied directly from the abstract whenever possible so the relevant section of the abstract can be highlighted.\n"
                        'Return ONLY a JSON object: {"decision": "include" or "exclude", "reason": "<1 sentence (max 2 sentences), verbatim from the abstract whenever possible>"}.\n\n'
                        f"<review>\n{rev_block}\n</review>\n\n"
                        f"<paper>\n{paper_block}\n</paper>"
                    )
                    parsed = self._run_oneshot_json(f"screen-rev {src['slug']}", prompt, model=eff_model)
                    if isinstance(parsed, dict):
                        raw_dec = str(parsed.get("decision") or "").strip().lower()
                        raw_inc = parsed.get("include")
                        if raw_dec in ("include", "exclude", "maybe"):
                            decision = "include" if raw_dec == "maybe" else raw_dec
                        elif isinstance(raw_inc, bool):
                            decision = "include" if raw_inc else "exclude"
                        if decision:
                            reason_txt = screening.clamp_sentences(str(parsed.get("reason") or ""), max_sentences=2, max_chars=500)
                            paper_method = "opencode"
                            used_method = "opencode"
                            try:
                                refuse_remote({"reason": reason_txt}, where="screen_review_sources")
                            except ValueError:
                                rejected_remote = True
                                decision = ""
                                reason_txt = ""
                except _CIRCUIT_BREAKER_EXCS:
                    oc_ok = False
                    decision = ""
                    reason_txt = ""
                except (AgentHTTPError, Exception):  # noqa: BLE001
                    decision = ""
                    reason_txt = ""

            if rejected_remote:
                skipped.append(src["id"])
                continue

            if not decision and paper_method != "opencode":
                src_tokens = screening.screening_tokens(f"{src['title']} {abstract_text}")
                matched_inc = sorted(
                    t for t in target_tokens if t in src_tokens or any(screening.token_stem_match(t, st) for st in src_tokens)
                )
                matched_exc = sorted(
                    t for t in exclude_tokens if t in src_tokens or any(screening.token_stem_match(t, st) for st in src_tokens)
                )
                if not target_tokens or matched_inc:
                    decision = "include"
                    reason_txt = screening.pick_verbatim_reason_from_abstract(
                        abstract_text, matched_inc, max_sentences=2, max_chars=500
                    )
                    if not reason_txt:
                        reason_txt = (
                            f"Title matches review scope: {', '.join(matched_inc[:6])}."
                            if matched_inc
                            else "Included for full review (when in doubt, include)."
                        )
                elif matched_exc:
                    decision = "exclude"
                    reason_txt = screening.pick_verbatim_reason_from_abstract(
                        abstract_text, matched_exc, max_sentences=2, max_chars=500
                    ) or f"Matches exclusion terms: {', '.join(matched_exc[:6])}."
                else:
                    decision = "exclude"
                    reason_txt = (
                        screening.clamp_sentences(abstract_text, max_sentences=1, max_chars=300)
                        or "Title and abstract do not match the review scope."
                    )
                try:
                    refuse_remote({"reason": reason_txt}, where="screen_review_sources")
                except ValueError:
                    reason_txt = (
                        f"Title matches review scope: {', '.join(matched_inc[:6])}."
                        if decision == "include" and matched_inc
                        else ("Included for full review (when in doubt, include)." if decision == "include" else "Title and abstract do not match the review scope.")
                    )

            if not decision:
                skipped.append(src["id"])
                continue

            eff_used_model = eff_model if paper_method == "opencode" else "heuristic"
            prop_id = ""

            def _propose_for_human() -> str | None:
                prop = proposals.create_proposal(
                    self.ws,
                    kind="inclusion",
                    target_type="review_inclusion",
                    target_id=f"{rev['id']}:{src['id']}",
                    after={"decision": decision, "reason": reason_txt},
                    reason=reason_txt,
                    actor="agent",
                    model=eff_used_model,
                )
                if prop.get("already_dismissed"):
                    return None
                return str(prop.get("id") or "")

            existing = _live_inclusion(src["id"])
            if existing is not None and existing["owner"] == "human":
                if existing["decision"] in ("include", "exclude"):
                    skipped.append(src["id"])
                    continue
                pid = _propose_for_human()
                if pid is None:
                    skipped.append(src["id"])
                    continue
                prop_id = pid
            else:
                try:
                    reviews.set_inclusion(
                        self.ws,
                        rev["id"],
                        src["id"],
                        decision,
                        reason=reason_txt,
                        actor="agent",
                        model=eff_used_model,
                    )
                except AuthorityError:
                    raced = _live_inclusion(src["id"])
                    if raced is not None and raced["owner"] == "human" and raced["decision"] == "maybe":
                        pid = _propose_for_human()
                        if pid is None:
                            skipped.append(src["id"])
                            continue
                        prop_id = pid
                    else:
                        skipped.append(src["id"])
                        continue

            if decision == "include":
                included_cnt += 1
            else:
                excluded_cnt += 1
            results.append({
                "source_id": src["id"],
                "decision": decision,
                "reason": reason_txt,
                "abstract_spans": screening.find_abstract_spans(abstract_text, reason_txt) if has_real_abstract else [],
                "proposal_id": prop_id or None,
            })

        return {
            "review_id": rev["id"],
            "review_slug": rev["slug"],
            "scanned": scanned,
            "included": included_cnt,
            "excluded": excluded_cnt,
            "results": results,
            "skipped": skipped,
            "method": used_method,
        }

    def suggest_new_collections(
        self,
        source_ids: list[str],
        *,
        parent_id: str | None = None,
        model: str | None = None,
    ) -> dict[str, Any]:
        """Suggest new thematic collections (or sub-collections under `parent_id`) from selected sources (read-only preview)."""
        all_cols = sources.list_collections(self.ws)
        existing_lower = {c["name"].strip().lower() for c in all_cols}
        parent_col = next((c for c in all_cols if c["id"] == parent_id), None) if parent_id else None
        if parent_id and parent_col is None:
            raise LookupError(f"parent collection not found: {parent_id}")

        picked_sources: list[dict[str, Any]] = []
        skipped: list[str] = []
        for raw_ref in dict.fromkeys(str(s or "").strip() for s in source_ids if str(s or "").strip()):
            try:
                src = sources.get_source(self.ws, raw_ref)
            except LookupError:
                skipped.append(raw_ref)
                continue
            if src["kind"] == "manuscript":
                skipped.append(src["id"])
                continue
            picked_sources.append(src)

        if not picked_sources:
            return {"method": "none", "parent_id": parent_id, "suggestions": [], "skipped": skipped}

        valid_id_set = {s["id"] for s in picked_sources}
        id_by_slug = {s["slug"]: s["id"] for s in picked_sources}
        eff_model, oc_ok = self._helper_model_and_status(model)

        suggestions: list[dict[str, Any]] = []
        method = "heuristic"

        if oc_ok:
            try:
                existing_list = "\n".join(f"- {c['path']}" for c in all_cols) or "(none)"
                briefs: list[str] = []
                for s in picked_sources[:40]:
                    card = s.get("card") if isinstance(s.get("card"), dict) else {}
                    summary = _one_line_prompt_text(card.get("summary") or "", 320)
                    if not summary:
                        summary = _one_line_prompt_text(ingest.get_source_page1(self.ws, s["id"]), 320)
                    briefs.append(
                        f"- id={s['id']} slug={_one_line_prompt_text(s['slug'])} title={_one_line_prompt_text(s['title'])!r} "
                        f"venue={_one_line_prompt_text(s.get('venue') or '')!r} year={s.get('year') or ''} | {summary}"
                    )
                parent_ctx = (
                    f"Propose focused sub-collections nested under existing collection {escape_prompt_tags(repr(parent_col['path']))} "
                    f"(description: {escape_prompt_tags(parent_col.get('description') or 'none')}).\n"
                    if parent_col
                    else "Propose cohesive top-level collections to organize these sources.\n"
                )
                prompt = (
                    f"{parent_ctx}"
                    "Rules:\n"
                    "- Suggest 2 to 6 clear, concise collection names (or 1-2 if very few sources).\n"
                    "- Do NOT duplicate any existing collection name.\n"
                    "- Every suggested collection must include at least one source id from <sources>, a 1-sentence description "
                    "(written to guide future matching), and a short reason.\n"
                    "- A source may appear in more than one collection when genuinely cross-cutting.\n"
                    'Return ONLY a JSON object: {"suggestions": [{"name": "...", "description": "...", '
                    '"source_ids": ["src-..."], "reason": "..."}]}.\n\n'
                    f"<existing-collections>\n{escape_prompt_tags(existing_list)}\n</existing-collections>\n\n"
                    f"<sources>\n{escape_prompt_tags(chr(10).join(briefs))}\n</sources>"
                )
                parsed = self._run_oneshot_json("suggest-new-collections", prompt, model=eff_model)
                raw_sugs = parsed.get("suggestions") if isinstance(parsed, dict) else None
                if isinstance(raw_sugs, list):
                    seen_names = set(existing_lower)
                    for item in raw_sugs[:8]:
                        if not isinstance(item, dict):
                            continue
                        cname = " ".join(str(item.get("name") or "").split())[:80]
                        if not cname or cname.lower() in seen_names:
                            continue
                        raw_sids = item.get("source_ids") if isinstance(item.get("source_ids"), list) else []
                        clean_sids: list[str] = []
                        for ref in raw_sids:
                            r = str(ref or "").strip()
                            resolved = r if r in valid_id_set else id_by_slug.get(r, "")
                            if resolved and resolved not in clean_sids:
                                clean_sids.append(resolved)
                        if not clean_sids:
                            continue
                        desc = " ".join(str(item.get("description") or "").split())[:320]
                        rsn = " ".join(str(item.get("reason") or "").split())[:240]
                        try:
                            refuse_remote({"name": cname, "description": desc, "reason": rsn}, where="suggest_new_collections")
                        except ValueError:
                            continue
                        seen_names.add(cname.lower())
                        suggestions.append({
                            "name": cname,
                            "parent_id": parent_id,
                            "description": desc,
                            "source_ids": clean_sids,
                            "reason": rsn,
                        })
                    if suggestions:
                        method = "opencode"
            except (AgentDown, AgentHTTPError, NotSandboxed, Exception):  # noqa: BLE001
                suggestions = []

        if not suggestions:
            suggestions = _suggest_new_collections_heuristic(
                picked_sources,
                existing_lower=existing_lower,
                parent_id=parent_id,
            )
            method = "heuristic"

        return {
            "method": method,
            "model": eff_model if method == "opencode" else None,
            "parent_id": parent_id,
            "suggestions": suggestions,
            "skipped": skipped,
        }

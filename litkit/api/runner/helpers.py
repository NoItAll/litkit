"""One-shot helper LLM tasks (auto-name, collections screening/suggestions, review screening) and offline heuristics."""
from __future__ import annotations

import contextlib
import json
import queue
import re
from collections import Counter
from typing import Any

from ...agent import AgentDown, AgentHTTPError, NotSandboxed, last_answer
from ...model_spec import parse_model_spec
from ...services import ingest, proposals, reviews, screening, search, sources, venues
from ...services.workspace import escape_prompt_tags, refuse_remote
from .prompt_context import _escape_chat_tags, _one_line_prompt_text

_PREPRINT_HINT_RE = re.compile(r"\b(?:arxiv|biorxiv|medrxiv|chemrxiv|ssrn|preprint|research\s+square)\b", re.I)
_PUB_META_HINT_RE = re.compile(r"(?:10\.\d{4,9}/[^\s]+|\b(?:proceedings|published\s+in|accepted\s+(?:at|to|in)|transactions\s+on|journal\s+of|ieee|acm|springer|elsevier|neurips|icml|iclr|acl|emnlp|cvpr|chi)\b)", re.I)
_COL_STOP = frozenset({
    "a", "an", "the", "of", "in", "on", "for", "to", "and", "or", "with", "by", "from", "at", "as", "is", "are",
    "via", "this", "that", "these", "those", "their", "into", "over", "about", "using", "used", "based", "paper",
    "study", "work", "data", "results", "methods", "analysis", "model", "models", "have", "been", "were", "will",
    "which", "approach", "system", "framework", "review", "evaluation", "empirical", "effect", "effects", "towards",
    "toward", "beyond", "under", "between", "through", "across", "within", "new", "large", "small", "multi",
})


def _parse_json_object(text: str) -> dict[str, Any] | None:
    raw = str(text or "").strip()
    if not raw:
        return None
    fenced = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw, re.S | re.I)
    candidates = [fenced.group(1)] if fenced else []
    start, end = raw.find("{"), raw.rfind("}")
    if start != -1 and end > start:
        candidates.append(raw[start : end + 1])
    candidates.append(raw)
    for cand in candidates:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict):
                return obj
        except ValueError:
            continue
    return None


def _meta_str_ok(val: str, max_len: int) -> bool:
    if not val or len(val) > max_len or "![" in val or "<" in val or ">" in val:
        return False
    try:
        refuse_remote(val, where="auto_name_source")
    except ValueError:
        return False
    return True


def _verify_page1_meta(cand: dict[str, Any], page1: str) -> dict[str, Any]:
    raw_title = str(cand.get("title") or "").strip()
    title = raw_title if (_meta_str_ok(raw_title, 300) and ingest._verify_printed_on_page1(raw_title, page1)) else ""
    raw_authors = cand.get("authors") if isinstance(cand.get("authors"), list) else []
    authors: list[str] = []
    seen_a: set[str] = set()
    for a in raw_authors:
        if len(authors) >= 50:
            break
        clean_a = str(a).strip()
        if _meta_str_ok(clean_a, 120) and clean_a not in seen_a and ingest._verify_printed_on_page1(clean_a, page1):
            seen_a.add(clean_a)
            authors.append(clean_a)
    raw_year = cand.get("year")
    year: int | None = None
    if isinstance(raw_year, int) and not isinstance(raw_year, bool):
        if 1900 <= raw_year <= 2099 and ingest._verify_printed_on_page1(str(raw_year), page1):
            year = raw_year
    elif isinstance(raw_year, str) and raw_year.strip().isdigit():
        yv = int(raw_year.strip())
        if 1900 <= yv <= 2099 and ingest._verify_printed_on_page1(str(yv), page1):
            year = yv
    raw_venue = str(cand.get("venue") or "").strip()
    venue = raw_venue if (_meta_str_ok(raw_venue, 200) and ingest._verify_printed_on_page1(raw_venue, page1)) else ""
    raw_doi = str(cand.get("doi") or "").strip()
    doi = raw_doi if (_meta_str_ok(raw_doi, 120) and ingest._verify_printed_on_page1(raw_doi, page1)) else ""
    verified = {"title": title, "authors": authors, "year": year, "venue": venue, "doi": doi}
    refuse_remote(verified, where="auto_name_source")
    return verified


def _has_any_meta(meta: dict[str, Any]) -> bool:
    return bool(meta.get("title") or meta.get("authors") or meta.get("year") is not None or meta.get("venue") or meta.get("doi"))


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
        co = Counter()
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


class HelpersMixin:
    """Mixin implementing one-shot helper LLM tasks for AgentRunner."""

    def _helper_model_and_status(self, model: str | None = None, *, check_opencode: bool = True) -> tuple[str | None, bool]:
        settings = self.get_settings()
        eff_model = (
            (model or "").strip()
            or (settings.get("small_model") or "").strip()
            or (settings.get("default_model") or "").strip()
            or None
        )
        oc_ok = False
        if check_opencode:
            try:
                oc_ok = bool((self.oc.check() or {}).get("ok"))
            except Exception:  # noqa: BLE001
                oc_ok = False
        return eff_model, oc_ok

    def _run_oneshot_json(
        self,
        title: str,
        prompt: str,
        *,
        model: str | None,
        agent: str = "helper",
        permissions: list[dict[str, str]] | None = None,
        timeout: float = 120,
    ) -> dict[str, Any] | None:
        self._require_sandbox()
        perms = permissions if permissions is not None else [{"action": "*", "resource": "*", "effect": "deny"}]
        sid = self.oc.create_session(title[:80], permissions=perms, agent=agent, model=model)
        q = self.hub.listen(sid)
        try:
            self.oc.prompt(sid, prompt)
            while True:
                try:
                    ev = q.get(timeout=timeout)
                except queue.Empty:
                    with contextlib.suppress(Exception):
                        self.hub.stop(sid)
                    raise
                if ev.get("t") == "idle":
                    break
            reply = last_answer(self.oc.messages(sid, limit=10))
        finally:
            self.hub.unlisten(sid, q)
            self.hub.forget(sid)
        return _parse_json_object(reply)

    def auto_name_source(
        self,
        ref: str,
        *,
        model: str | None = None,
        apply: bool = True,
        inspect_more: bool | None = None,
    ) -> dict[str, Any]:
        """Extract & verify bibliographic metadata for a source (page 1 -> optional bounded full-paper inspection -> offline heuristic)."""
        def _src_snap(s: dict[str, Any]) -> tuple[Any, ...]:
            return (s.get("updated_at"), s.get("title"), list(s.get("authors") or []), s.get("year"), s.get("venue"), s.get("doi"), s.get("slug"), s.get("owner"))

        src = sources.get_source(self.ws, ref)
        start_snapshot = _src_snap(src)
        page1 = ingest.get_source_page1(self.ws, src["id"])
        settings = self.get_settings()
        eff_inspect_more = bool(settings.get("auto_name_inspect_more", False)) if inspect_more is None else bool(inspect_more)
        eff_model, oc_ok = self._helper_model_and_status(model, check_opencode=(src["kind"] != "manuscript"))
        existing_venues = [
            str(r["venue"])
            for r in self.ws.db.conn.execute(
                "SELECT DISTINCT venue FROM sources WHERE venue != '' AND kind != 'manuscript' AND id != ?",
                (src["id"],),
            ).fetchall()
        ]

        method = "heuristic"
        verified: dict[str, Any] = {"title": "", "authors": [], "year": None, "venue": "", "doi": ""}

        if page1.strip():
            if oc_ok and src["kind"] != "manuscript":
                try:
                    prompt = (
                        "Extract bibliographic metadata from the following page 1 text.\n"
                        "Return ONLY a single JSON object with keys: "
                        '{"title": string, "authors": [string], "year": integer or null, "venue": string, "doi": string}.\n'
                        'Use ONLY exact text printed on page 1. Leave any field empty ("", [], or null) if not printed on page 1.\n\n'
                        f"<paper-text>\n{escape_prompt_tags(page1)}\n</paper-text>"
                    )
                    parsed = self._run_oneshot_json(f"auto-name {src['slug']}", prompt, model=eff_model)
                    if parsed:
                        cand = _verify_page1_meta(parsed, page1)
                        if _has_any_meta(cand):
                            verified = cand
                            method = "opencode"
                except (AgentDown, AgentHTTPError, NotSandboxed, Exception):  # noqa: BLE001
                    pass

            if not _has_any_meta(verified):
                heur = ingest.extract_page1_heuristic(page1, existing_venues=existing_venues)
                verified = _verify_page1_meta(heur, page1)
                if not verified.get("venue") and heur.get("venue"):
                    verified["venue"] = heur["venue"]
                method = "heuristic"

        missing_fields = [k for k in ("title", "authors", "year", "venue", "doi") if not verified.get(k)]
        if eff_inspect_more and missing_fields and oc_ok and src["kind"] != "manuscript":
            full_text = ingest.get_source_full_text(self.ws, src["id"])
            core_missing = any(k in missing_fields for k in ("title", "authors", "year"))
            rest_text = full_text[len(page1):] if full_text else ""
            skip_preprint = (
                not core_missing
                and bool(_PREPRINT_HINT_RE.search(page1))
                and not bool(_PUB_META_HINT_RE.search(rest_text))
            )
            if full_text and len(full_text) > len(page1) + 20 and not skip_preprint:
                try:
                    raw_rel = f"sources/papers/{src['id']}/raw.md"
                    perms = [
                        {"action": "*", "resource": "*", "effect": "deny"},
                        {"action": "read", "resource": raw_rel, "effect": "allow"},
                        {"action": "read", "resource": ".*", "effect": "deny"},
                        {"action": "read", "resource": "*/.*", "effect": "deny"},
                        {"action": "read", "resource": "*.env*", "effect": "deny"},
                        {"action": "read", "resource": "sources/manuscripts/*", "effect": "deny"},
                    ]
                    prompt = (
                        f"Some bibliographic metadata fields were not found on page 1: {', '.join(missing_fields)}.\n"
                        f"You may selectively read `{raw_rel}` (check title/headers, copyright footers, last page, or acknowledgments) "
                        "to see if those missing fields are printed elsewhere in the paper.\n"
                        "IMPORTANT: If you do not expect a missing field to appear in the paper (e.g. a preprint with no conference/DOI), "
                        'terminate immediately and return empty values ("", [], or null) — do NOT guess or read unnecessarily.\n'
                        "Return ONLY a single JSON object with keys: "
                        '{"title": string, "authors": [string], "year": integer or null, "venue": string, "doi": string}.'
                    )
                    parsed = self._run_oneshot_json(
                        f"auto-name-full {src['slug']}", prompt, model=eff_model, agent="analyst", permissions=perms
                    )
                    if parsed:
                        cand_full = _verify_page1_meta(parsed, full_text)
                        filled_any = False
                        for k in missing_fields:
                            if cand_full.get(k):
                                verified[k] = cand_full[k]
                                filled_any = True
                        if filled_any:
                            method = "opencode-full"
                except (AgentDown, AgentHTTPError, NotSandboxed, Exception):  # noqa: BLE001
                    pass

        if verified.get("venue"):
            verified["venue"] = venues.normalize_venue(verified["venue"], existing_venues=existing_venues)

        eff_title = verified["title"] or src["title"]
        eff_authors = verified["authors"] or src["authors"]
        eff_year = verified["year"] if verified["year"] is not None else src["year"]
        proposed_slug = sources.make_default_slug(eff_title, eff_authors, eff_year)

        if apply and _has_any_meta(verified):
            try:
                latest = sources.get_source(self.ws, src["id"])
            except LookupError:
                return {"applied": False, "method": method, "extracted": verified, "proposed_slug": proposed_slug}
            if _src_snap(latest) != start_snapshot:
                f_title = verified["title"] if not (latest.get("title") or "").strip() else ""
                f_authors = verified["authors"] if not (latest.get("authors") or []) else []
                f_year = verified["year"] if latest.get("year") is None else None
                f_venue = verified["venue"] if not (latest.get("venue") or "").strip() else ""
                f_doi = verified["doi"] if not (latest.get("doi") or "").strip() else ""
                if not (f_title or f_authors or f_year is not None or f_venue or f_doi):
                    return {"applied": False, "method": method, "extracted": verified, "source": latest, "proposed_slug": latest["slug"]}
                updated = sources.rename_from_meta(
                    self.ws, src["id"], title=f_title, authors=f_authors or None, year=f_year, venue=f_venue, doi=f_doi,
                    slug=latest["slug"], actor="human", promote_human=(latest.get("owner") == "human"),
                )
                return {"applied": True, "method": method, "extracted": verified, "source": updated}
            is_oc = method in ("opencode", "opencode-full")
            updated = sources.rename_from_meta(
                self.ws,
                src["id"],
                title=verified["title"],
                authors=verified["authors"] or None,
                year=verified["year"],
                venue=verified["venue"],
                doi=verified["doi"],
                actor="human",
                promote_human=(False if is_oc else src.get("owner") == "human"),
                **({"origin_actor": "agent", "origin_model": eff_model or ""} if is_oc else {}),
            )
            return {"applied": True, "method": method, "extracted": verified, "source": updated}
        return {"applied": False, "method": method, "extracted": verified, "proposed_slug": proposed_slug}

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

    def suggest_collections_batch(
        self,
        source_ids: list[str],
        *,
        model: str | None = None,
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

        for raw_ref in dict.fromkeys(str(s or "").strip() for s in source_ids if str(s or "").strip()):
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
                        "- Match by underlying topic, research problem, and concepts — NOT just exact keyword overlap. "
                        "Treat synonyms, closely related terms, and adjacent constructs as matches "
                        "(e.g., 'collaboration', 'collective work', 'coordination', 'pair programming', or 'human-AI teaming' "
                        "for a teamwork collection; 'onboarding', 'training', 'education', 'skill acquisition', or 'mastery' "
                        "for a learning collection).\n"
                        "- If a collection covers multiple themes (e.g., 'A & B' or a multi-part description), a paper that "
                        "substantively addresses any of those themes — or their intersection — is a match; it does not need "
                        "to cover every word in the collection name.\n"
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
                    parsed = self._run_oneshot_json(f"suggest-cols {src['slug']}", prompt, model=eff_model)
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
                except (AgentDown, NotSandboxed, TimeoutError, OSError, queue.Empty):
                    oc_ok = False
                    picks = []
                except (AgentHTTPError, Exception):  # noqa: BLE001
                    picks = []

            if not picks and paper_method != "opencode":
                heur = sources.suggest_collections(self.ws, src["id"])
                for h in heur[:4]:
                    if h["name"] in current_cols:
                        continue
                    picks.append(h["name"])
                    h_reason = screening.clamp_sentences(str(h.get("reason") or ""), max_sentences=2, max_chars=500)
                    if not h_reason:
                        terms = ", ".join(h.get("matched_terms") or [])
                        h_reason = f"Matched terms: {terms}" if terms else ""
                    if h_reason:
                        reasons_map[h["name"]] = h_reason
                if heur:
                    score = float(heur[0].get("score") or 0.0)

            if not picks:
                skipped.append(src["id"])
                continue

            summary_reason = "; ".join(f"{c}: {reasons_map[c]}" if c in reasons_map else c for c in picks)[:1000]
            prop = proposals.upsert_collection_proposal(
                self.ws,
                src["id"],
                add=picks,
                reasons=reasons_map,
                reason=summary_reason,
                score=score,
                actor="agent",
                model=eff_model if paper_method == "opencode" else "heuristic",
            )
            created.append(prop)

        return {"created": created, "skipped": skipped, "method": used_method}

    def scan_collection_sources(
        self,
        collection_ref: str,
        *,
        source_ids: list[str] | None = None,
        model: str | None = None,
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

        for raw_ref in candidate_refs:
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
                        "- Judge by underlying topic, research problem, and concepts — NOT just exact keyword overlap. "
                        "Treat synonyms, closely related terms, and adjacent constructs as strong evidence of fit "
                        "(e.g., 'collaboration', 'collective work', 'coordination', 'pair programming', or 'human-AI teaming' "
                        "fit a teamwork collection; 'onboarding', 'training', 'education', 'skill acquisition', or 'mastery' "
                        "fit a learning collection).\n"
                        "- If the collection covers multiple themes (e.g., 'A & B' or a multi-part description), a paper that "
                        "substantively addresses any of those themes — or their intersection — SHOULD be included; it does not "
                        "need to cover every word in the collection name.\n"
                        "- When in doubt, include it: set include=true whenever the paper clearly or plausibly relates to the "
                        "collection's scope or is borderline; set include=false only when the title and abstract clearly show it is unrelated.\n"
                        "- Write 'reason' as 1 sentence (MAXIMUM 2 sentences) explaining why the paper is relevant. "
                        "Use verbatim wording copied directly from the abstract whenever possible.\n"
                        'Return ONLY a JSON object: {"include": true or false, "reason": "<1 sentence (max 2 sentences), verbatim from the abstract whenever possible>"}.\n\n'
                        f"<collection>\n{col_block}\n</collection>\n\n"
                        f"<paper>\n{paper_block}\n</paper>"
                    )
                    parsed = self._run_oneshot_json(f"scan-col {src['slug']}", prompt, model=eff_model)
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
                except (AgentDown, NotSandboxed, TimeoutError, OSError, queue.Empty):
                    oc_ok = False
                    include = False
                except (AgentHTTPError, Exception):  # noqa: BLE001
                    include = False

            if not include and paper_method != "opencode":
                heur = sources.suggest_collections(self.ws, src["id"], limit=None)
                match = next((h for h in heur if h["id"] == col["id"] or h["name"] == col["name"]), None)
                if match is not None:
                    include = True
                    reason_txt = screening.clamp_sentences(str(match.get("reason") or ""), max_sentences=2, max_chars=500)
                    if not reason_txt:
                        terms = ", ".join(match.get("matched_terms") or [])
                        reason_txt = f"Matched terms: {terms}" if terms else f"Related to {col['name']}"
                    score = float(match.get("score") or 0.0)

            if not include:
                skipped.append(src["id"])
                continue

            reasons_map = {col["name"]: reason_txt} if reason_txt else {}
            summary_reason = f"{col['name']}: {reason_txt}"[:1000] if reason_txt else col["name"]
            prop = proposals.upsert_collection_proposal(
                self.ws,
                src["id"],
                add=[col["name"]],
                reasons=reasons_map,
                reason=summary_reason,
                score=score,
                actor="agent",
                model=eff_model if paper_method == "opencode" else "heuristic",
                merge=True,
            )
            created.append(prop)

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
                candidate_refs = []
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

        target_tokens = screening.screening_tokens(
            " ".join([rev["title"], *questions, *inc_criteria])
        )
        exclude_tokens = screening.screening_tokens(" ".join(exc_criteria))

        results: list[dict[str, Any]] = []
        skipped: list[str] = []
        scanned = 0
        included_cnt = 0
        excluded_cnt = 0
        used_method = "heuristic"

        for raw_ref in candidate_refs:
            try:
                src = sources.get_source(self.ws, raw_ref)
            except LookupError:
                skipped.append(raw_ref)
                continue
            if src["kind"] == "manuscript" or src["id"] in human_decided_ids:
                skipped.append(src["id"])
                continue
            if not force and (src["id"] in already_screened or src["slug"] in already_screened):
                skipped.append(src["id"])
                continue

            scanned += 1
            paper_block, abstract_text, _ = self._source_title_abstract_block(src, include_assigned=False)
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
                except (AgentDown, NotSandboxed, TimeoutError, OSError, queue.Empty):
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

            existing = existing_inclusions.get(src["id"])
            eff_used_model = eff_model if paper_method == "opencode" else "heuristic"
            prop_id = ""
            if existing is not None and existing["owner"] == "human":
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
                    skipped.append(src["id"])
                    continue
                prop_id = str(prop.get("id") or "")
            else:
                reviews.set_inclusion(
                    self.ws,
                    rev["id"],
                    src["id"],
                    decision,
                    reason=reason_txt,
                    actor="agent",
                    model=eff_used_model,
                )

            if decision == "include":
                included_cnt += 1
            else:
                excluded_cnt += 1
            results.append({
                "source_id": src["id"],
                "decision": decision,
                "reason": reason_txt,
                "abstract_spans": screening.find_abstract_spans(abstract_text, reason_txt),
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

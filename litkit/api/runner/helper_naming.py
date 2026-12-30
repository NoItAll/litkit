"""One-shot bibliographic auto-naming and verbatim abstract extraction helpers."""
from __future__ import annotations

import re
from typing import Any

from ...agent import AgentDown, AgentHTTPError, NotSandboxed
from ...services import ingest, screening, sources, venues
from ...services.workspace import escape_prompt_tags, refuse_remote

_PREPRINT_HINT_RE = re.compile(r"\b(?:arxiv|biorxiv|medrxiv|chemrxiv|ssrn|preprint|research\s+square)\b", re.I)
_PUB_META_HINT_RE = re.compile(
    r"(?:10\.\d{4,9}/[^\s]+|\b(?:proceedings|published\s+in|accepted\s+(?:at|to|in)|transactions\s+on|journal\s+of|ieee|acm|springer|elsevier|neurips|icml|iclr|acl|emnlp|cvpr|chi)\b)",
    re.I,
)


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


class NamingHelperMixin:
    """Mixin providing page-1 verified bibliographic auto-naming and verbatim abstract extraction."""

    def auto_name_source(
        self,
        ref: str,
        *,
        model: str | None = None,
        apply: bool = True,
        inspect_more: bool | None = None,
        keep_title: bool = False,
    ) -> dict[str, Any]:
        """Extract & verify bibliographic metadata for a source (page 1 -> optional bounded full-paper inspection -> offline heuristic)."""
        def _src_snap(s: dict[str, Any]) -> tuple[Any, ...]:
            return (s.get("updated_at"), s.get("title"), list(s.get("authors") or []), s.get("year"), s.get("venue"), s.get("doi"), s.get("slug"), s.get("owner"))

        src = sources.get_source(self.ws, ref)
        start_snapshot = _src_snap(src)
        page1 = ingest.get_source_page1(self.ws, src["id"])
        settings = self.get_settings()
        eff_inspect_more = bool(settings.get("auto_name_inspect_more", False)) if inspect_more is None else bool(inspect_more)
        eff_model, oc_ok = self._helper_model_and_status(model, check_opencode=True)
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
            if oc_ok:
                try:
                    if src["kind"] == "paper":
                        prompt = (
                            "Extract bibliographic metadata from the following page 1 text.\n"
                            "Return ONLY a single JSON object with keys: "
                            '{"title": string, "authors": [string], "year": integer or null, "venue": string, "doi": string, '
                            '"abstract_start": string, "abstract_end": string}.\n'
                            'Use ONLY exact text printed on page 1. Leave any field empty ("", [], or null) if not printed on page 1.\n'
                            'Set "abstract_start" to the exact verbatim first 6-12 words and "abstract_end" to the exact '
                            'verbatim last 6-12 words of the abstract or whichever opening passage on page 1 is closest '
                            'to an abstract (the word "Abstract" does not have to be present; exclude titles, authors, '
                            'affiliations, headers, DOIs, keywords, and any Abstract heading); leave both "" only if '
                            'no summary or opening prose appears on page 1.\n\n'
                            f"<paper-text>\n{escape_prompt_tags(page1)}\n</paper-text>"
                        )
                    else:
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
                        if apply and src["kind"] == "paper":
                            abs_start = str(parsed.get("abstract_start") or "").strip()
                            abs_end = str(parsed.get("abstract_end") or "").strip()
                            if abs_start and abs_end:
                                sliced_abs = screening.slice_abstract_by_anchors(page1, abs_start, abs_end)
                                if not sliced_abs:
                                    raw_head = screening.read_source_opening_text(self.ws, src["id"], src["kind"], max_chars=16_000)
                                    sliced_abs = screening.slice_abstract_by_anchors(raw_head, abs_start, abs_end)
                                if sliced_abs:
                                    screening.set_source_abstract(self.ws, src["id"], sliced_abs, status="found")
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
            if _src_snap(latest) != start_snapshot or keep_title:
                f_title = "" if keep_title else (verified["title"] if not (latest.get("title") or "").strip() else "")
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

    def extract_source_abstract_llm(
        self,
        src: dict[str, Any],
        *,
        model: str | None = None,
        force: bool = False,
        oc_ok: bool | None = None,
    ) -> dict[str, Any]:
        """Extract and cache a paper's verbatim abstract via LLM start/stop anchors and computational slicing."""
        if src.get("kind") != "paper":
            return {"text": "", "is_abstract": False, "method": "skipped"}

        sid = str(src["id"])
        if not force:
            row = self.ws.db.conn.execute(
                "SELECT abstract_text, abstract_status FROM sources WHERE id = ?",
                (sid,),
            ).fetchone()
            if row is not None:
                st = str(row["abstract_status"] or "")
                txt = str(row["abstract_text"] or "").strip()
                if st == "found" and txt:
                    return {"text": txt, "is_abstract": True, "method": "cached"}
                if st == "none":
                    return {"text": "", "is_abstract": False, "method": "cached"}

        raw_head = screening.read_source_opening_text(self.ws, sid, src["kind"], max_chars=16_000)
        if not raw_head.strip():
            return {"text": "", "is_abstract": False, "method": "none"}

        eff_model, checked_ok = self._helper_model_and_status(model, check_opencode=(oc_ok is None))
        if not (checked_ok if oc_ok is None else oc_ok):
            return {**screening.get_source_abstract(self.ws, sid, allow_fallback=False), "method": "heuristic"}

        prompt = (
            "Locate the abstract—or, if there is no explicit abstract, whichever prose passage in the opening text "
            "is closest to an abstract (such as an unlabeled opening summary, lead/overview paragraph, executive summary, "
            "or concise introductory overview)—of this document.\n"
            'The word or heading "Abstract" does NOT have to be present.\n'
            "Do NOT summarize or rewrite the text. Return ONLY a single JSON object with exact start and end anchor phrases:\n"
            '{"has_abstract": true or false, '
            '"start": "<exact verbatim first 6-12 words of that passage, excluding any heading>", '
            '"end": "<exact verbatim last 6-12 words of that passage>"}\n'
            "Rules:\n"
            "- Prefer an explicit abstract when present; otherwise pick the opening prose passage that best summarizes "
            "the document's topic, purpose, method, or main takeaway.\n"
            "- NEVER include titles, authors, affiliations, emails, ORCIDs, dates, DOIs, copyright notices, "
            "journal headers/footers, keywords, article info, or highlights.\n"
            "- Both `start` and `end` MUST be copied verbatim from the selected passage in <paper-text>.\n"
            '- Return {"has_abstract": false, "start": "", "end": ""} ONLY if <paper-text> contains no usable prose '
            "passage at all (e.g., only bibliographic metadata or a bare cover page).\n\n"
            f"<paper-text>\n{escape_prompt_tags(raw_head)}\n</paper-text>"
        )
        try:
            parsed = self._run_oneshot_json(f"extract-abstract {src['slug']}", prompt, model=eff_model)
        except Exception:  # noqa: BLE001
            parsed = None

        if isinstance(parsed, dict):
            raw_has = parsed.get("has_abstract")
            has_abs = (
                raw_has if isinstance(raw_has, bool)
                else raw_has.strip().lower() == "true" if isinstance(raw_has, str) and raw_has.strip().lower() in ("true", "false")
                else None
            )
            if has_abs is False:
                screening.set_source_abstract(self.ws, sid, "", status="none")
                return {"text": "", "is_abstract": False, "method": "opencode"}
            raw_start = str(parsed.get("start") or "").strip()
            raw_end = str(parsed.get("end") or "").strip()
            if (has_abs is True or (has_abs is None and raw_start and raw_end)) and raw_start and raw_end:
                sliced = screening.slice_abstract_by_anchors(raw_head, raw_start, raw_end)
                if sliced:
                    screening.set_source_abstract(self.ws, sid, sliced, status="found")
                    return {"text": sliced, "is_abstract": True, "method": "opencode"}

        return {**screening.get_source_abstract(self.ws, sid, allow_fallback=False), "method": "fallback"}

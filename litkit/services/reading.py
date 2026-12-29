"""What to read next: works the library's papers cite but that are not in it, from the papers' own reference lists.

Offline and derived: nothing is stored and nothing is looked up. A work disappears from the list once its paper is added.
"""
from __future__ import annotations

import functools
import json
import re
from typing import Any

from .. import grounding
from ..db import JSON_EACH_SQL, json_id_array
from ._common import norm_doi
from .sources import descendant_collection_ids
from .workspace import Workspace, safe_child

AFTER = re.compile(r"\s*(?:[A-Z\d]{1,3}\.?\s+)?(?:Appendi(?:x|ces)|APPENDI(?:X|CES)|Anh[aä]ng|Suppl|Acknowledg|Danksagung|Author [Cc]ontrib|Funding\b|"
                   r"Conflicts? of [Ii]nterest|Competing [Ii]nterests?|Eidesstattliche).{0,90}")  # a line that ends a list
ITEM = re.compile(r"\n(?=\s*[-*+•]\s)")  # a list item starts
REFS = re.compile(r"(?![\dIVX]+\.?\s+literature\W*$)(?:[\dIVX]+\.?\s+)?(?:references?(?: and notes| list| cited)?|"
                  r"notes and references|bibliograph(?:y|ie)|bibliografie|literature(?: cited)?|works cited|"
                  r"literatur(?:verzeichnis|angaben)?|quellen(?:verzeichnis)?)\W*", re.I)  # "2 Literature": related work
BOLD = re.compile(r"^\s*\*\*[^*]+\*\*\s*$|\*\*(?=[^*]*\s[^*]*\s)[^*,]+\*\*")  # a bold paragraph, **Appendix A. Proofs**
NUM = re.compile(r"(?:^|(?<=\n)|(?<=[.\d]\s))(?:\[(\d{1,3})\]|(\d{1,3})[.)](?=\s))")  # [n], n. or n) opening an entry
NAME = r"(?:[a-z]{1,6}\s){0,3}[A-ZÀ-Þ][\w'’-]+"  # a surname: Smith, LeCun, O'Brien, van der Berg
ENTRY = re.compile(rf"{NAME}(?:\s{NAME})?,\s*[A-ZÀ-Þ]|{NAME}\s[A-Z]{{1,3}}[,.]|(?:[A-Z]\.\s?)+{NAME},"
                   rf"|[A-ZÀ-Þ][^()\d]{{0,80}}?\.\s\(?(?:19|20)\d\d")  # authors opening an entry: Smith, J; Smith JA.; WHO. (2020)
START = re.compile(rf"{ENTRY.pattern}|[A-ZÀ-Þ][^()\d]{{0,80}}?\s?\((?:19|20)\d\d")  # in a reference list also: Müller (2019)
NEW = re.compile(rf"(?<=[^\s,&])(?<!\band)\s+(?=(?:{NAME}\s)?{NAME},\s(?:[A-Z][a-z]?\.\s?-?)+[^()]{{0,100}}?\(?(?:19|20)\d\d"
                 rf"|(?:[A-ZÀ-Þ][\w'’-]+\s){{0,5}}[A-ZÀ-Þ][\w'’-]+\.\s\((?:19|20)\d\d)")  # García Márquez, G. … 2019; WHO. (2020)
AUTHORS = re.compile(rf"^(?:(?:{NAME},\s(?:[A-Z][a-z]?\.[\s-]?)+|{NAME}\s[A-Z]{{1,3}}(?=[,.])|(?:[A-Z]\.[\s-]?)+{NAME})"
                     rf"(?:,?\s?(?:&|and)\s|,\s)?)+(?:et\sal\.?)?[.,]?\s*")  # LeCun, Y. & …; Smith J, Brown KL.; A. Smith and …
QUOTED = re.compile(r"(?:[“\"]|(?<!\w)[‘'])(.{2,}?)(?:(?<=[,.?!])[”\"’']|[”\"’'](?=[,.;]))")  # “Title,” 'Title', not "A": B
YEARMARK = re.compile(r"\((?:19|20)\d\d[a-z]?[^)]{0,20}\)[.:,]?\s+|\.\s(?:19|20)\d\d[a-z]?\.\s+")  # (2019). (2019): . 2019.
SENT = re.compile(r"(?<!\b[A-Z])\.\s+|,?\s+[Ii]n:\s")  # where a title ends
VENUE = re.compile(r"\d+\s*\(\d+\)|(?i:\b(?:pp?|vol|no|s)\.\s*\d|https?:|\bdoi\b)|(?:\d\s*[-–]\s*\d+|\((?:19|20)\d\d\))$"
                   r"|^[A-Z][\w.&:'’-]*(?:\s[A-Z][\w.&:'’-]*)*,?\s(?:19|20)\d\d$"  # 12(3), pp. 1, 436-444, (2015); Proc. CVPR, 2016
                   r"|^[A-Z]\w*(?:\s[A-Z]\w*)?:\s(?!(?:The|An?)\s)[A-Z][\w&]*(?:\s[A-Z][\w&]*){0,2}$"  # Berlin: Springer
                   r"|^(?=(?:.*\s)?[B-HJ-Z](?:\s|$))(?:[A-Z][\w'’.-]{0,5}\s)+[A-Z][\w'’.-]{0,5}$")  # N Engl J Med, not Big Data
DOI = re.compile(r"\b10\.\d{4,9}/\s?[^\s\"]+(?:-\s[^\s\"]+)*")  # a line break after "/" or "-" is joined
YEAR = re.compile(r"\b(?:19|20)\d{2}(?=[a-z]?\b)")


def _unnumber(text):
    return (text[m.end():] if (m := NUM.match(text := text.strip())) else text).strip()


def _starts(t, num, prev):
    """Where entries start in a block: at each next number in sequence ([n], n. or n)) in a numbered list;
    else at authors that open the block, and where a new "Surname, X." + year follows a year (`prev`: the
    entry that the block's first part may continue)."""
    out, n = [] if num else [0] * bool(START.match(t)), None
    for m in NUM.finditer(t) if num else NEW.finditer(t):
        if not num and YEAR.search(t[out[-1]:m.start()] if out else prev + t[:m.start()]):
            out.append(m.end())
        elif num and (n is None or int(m.group(1) or m.group(2)) == n + 1):
            out, n = out + [m.start()], int(m.group(1) or m.group(2))
    return out


def _name(text: str) -> str:
    return re.sub(r"\b([A-Z]) (?=[A-Z]{3})", r"\1", re.sub(r"[#*_\s]+", " ", text).strip())  # R EFERENCES


def _blocks(md: str) -> list[tuple[bool, str]]:
    """(is a heading, text) for each paragraph, list item and heading of raw.md, without page marks and comments. Plain
    text extraction has no blank lines, so a line that only says "References", or "Appendix …", is a heading too."""
    out: list[tuple[bool, str]] = []
    for para in re.split(r"\n\s*\n", re.sub(r"<!--.*?-->", "\n\n", md, flags=re.S)):
        text: list[str] = []
        for line in [*para.strip().split("\n"), "#"]:
            if line.startswith("#") or line[:1].isupper() | line[:1].isdigit() and REFS.fullmatch(_name(line)) or AFTER.fullmatch(line):
                out += [(False, t) for t in ITEM.split("\n".join(text)) if t.strip()]
                out.append((True, line.lstrip("# ")))
                text = []
            else:
                text.append(line)
        if out[-1] == (True, ""):  # the end of the paragraph
            out.pop()
    return out


def references(md: str) -> list[str]:
    """The entries of a paper's reference list: what follows a References heading (or a paragraph that only says so), up
    to the next other heading or bold text. Text before a block's first entry continues the previous one, unless it brings
    a second year or DOI (a running header, say). An entry needs a year or a DOI. Under "Literature" the first block must
    open an entry, else it is related work."""
    out: list[str] = []
    on, num, lit = False, None, False
    for heading, text in _blocks(md):
        name = _name(text)
        if heading or REFS.fullmatch(name):
            on, num, lit = bool(REFS.fullmatch(name)), None, "literature" in name.lower()
        elif on:
            t = re.sub(r"^\s*[-*+•]\s+", "", text[:(m := BOLD.search(text)) and m.start()])
            if num is None and lit and not (YEAR.search(t) and (NUM.match(t) or ENTRY.match(t))):
                on = False
                continue
            on, num = not m, bool(NUM.match(t)) if num is None else num  # the list's first entry: numbered?
            cut = _starts(t, num, out[-1] if out else "") or [0] * (not out)
            head = t[:cut[0]] if cut else t
            if out and head.strip() and not any(R.search(head) and R.search(out[-1]) for R in (YEAR, DOI)):
                out[-1] += " " + head
            out += [_unnumber(t[a:z]) for a, z in zip(cut, [*cut[1:], None])]
    entries = [" ".join(re.sub(r"(?<=[a-zß-ÿ])-\n(?=[a-zß-ÿ])", "", e).split()) for e in out]
    return [e for e in entries if YEAR.search(e) or DOI.search(e)]


def _doi(text):
    """The first DOI in a text, without the punctuation after it (brackets only when unbalanced)."""
    if not (m := DOI.search(text)):
        return None
    d = re.sub(r"\s", "", m.group())
    while d[-1] in ".,;" or d[-1] in ")]>" and d.count(d[-1]) > d.count("([<"[")]>".index(d[-1])]):
        d = d[:-1]
    return d


def _plain(text):
    """Only authors: no digit, no lowercase word of 4+ letters but "and"."""
    return not re.search(r"\d|\b(?!and\b)[a-z]{4,}", text)


def parse(entry):
    """{title, year, doi} guessed from one reference entry. The title follows the authors' year (APA,
    Harvard, ACM, Chicago, German), or else the authors (Nature, Vancouver, IEEE, MLA); quoted there, the
    quotes delimit it. "" when the guess is one unquoted word or looks like a venue, place or volume."""
    entry = _unnumber(entry)
    year = int(m.group()) if (m := YEAR.search(entry)) else None
    m = m if (m := YEARMARK.search(entry)) and _plain(entry[:m.start()]) else None  # the authors' year
    q = QUOTED.match(entry, m.end()) if m else q if (q := QUOTED.search(entry)) and _plain(entry[:q.start()]) else None
    if q:
        title = q.group(1)
    elif m:
        title = SENT.split(entry[m.end():])[0]
    else:  # no authors found: the first part is an organisation, say
        parts = SENT.split(rest := AUTHORS.sub("", entry, 1)) + [""]
        title = parts[rest == entry]
    title = " ".join(title.split()).strip(" ,.")
    ok = (q or len(title.split()) > 1) and not VENUE.search(title)
    return {"title": title[:300] if ok else "", "year": year, "doi": _doi(entry)}


def authors(entry):
    """The author names opening a reference entry, as written ("et al." dropped; an organisation is one name);
    [] if none are recognised: the text before the authors' year, else what AUTHORS matches."""
    entry = _unnumber(entry)
    m = YEARMARK.search(entry)
    head = entry[:m.start()] if m and _plain(entry[:m.start()]) else (a.group() if (a := AUTHORS.match(entry)) else "")
    head = re.sub(r"\bet\s+al\b\.?", "", head).strip(" ,;:")
    parts = re.split(r"\s*(?:;|&|\band\b|\bu\.\s)\s*|(?<=\.),\s*(?=[A-ZÀ-Þ])|,\s*(?=(?:[A-Z]\.\s?)+[A-ZÀ-Þ]"
                     r"|[A-ZÀ-Þ][\w'’-]+\s[A-Z]{1,3}\b)", head)
    return [p.strip(" ,;:") for p in parts if p.strip(" ,;:")]

_doi_key = norm_doi


def _title_key(title: str | None) -> str:
    return re.sub(r"\W+", "", grounding.fold(title or ""))


@functools.lru_cache(maxsize=4096)
def _cited(path: str, stamp: int) -> tuple[dict[str, Any], ...]:
    """Works in one paper's reference list; `stamp` (the file's time) keeps it current."""
    with open(path, encoding="utf-8", errors="replace") as f:
        return tuple({**parse(e), "authors": authors(e)[:6], "entry": e[:600]} for e in references(f.read()))


def reading_list(ws: Workspace, *, collection: str = "") -> dict[str, Any]:
    """Works cited by the library's papers (or one collection's) but missing from it, most cited first."""
    sources = [dict(r) for r in ws.db.conn.execute("SELECT id, slug, kind, title, year, doi, parent_source_id FROM sources WHERE kind NOT IN ('manuscript', 'transcript') ORDER BY slug")]
    have_doi = {k for s in sources if (k := _doi_key(s["doi"]))}
    have_title: dict[str, set[int | None]] = {}
    for s in sources:
        if tk := _title_key(s["title"]):
            have_title.setdefault(tk, set()).add(s["year"])
    if collection:
        cols = descendant_collection_ids(ws, [collection])
        members = {
            r[0]
            for r in ws.db.conn.execute(
                f"SELECT source_id FROM source_collections WHERE collection_id IN ({JSON_EACH_SQL})",
                (json_id_array(cols),),
            )
        }
        sources = [s for s in sources if s["id"] in members]

    works: list[dict[str, Any]] = []
    by_key: dict[Any, dict[str, Any]] = {}

    def add(w: dict[str, Any], src: dict[str, Any]) -> None:
        doi, title, year = _doi_key(w["doi"]), _title_key(w["title"]), w["year"]
        # A short title ("Deep learning") names one work only together with its year.
        name = (title, year) if len((w["title"] or "").split()) <= 3 else title
        known = have_title.get(title) if title else None
        if not (doi or title) or doi in have_doi or known and (name == title or not year or year in known or None in known):
            return
        hit = by_key.get(("doi", doi)) if doi else None
        if hit is None and title and (same := by_key.get(name)) and not (doi and _doi_key(same["doi"])):
            hit = same
        if hit is None:
            hit = {"title": w["title"], "authors": w["authors"], "year": year, "doi": w["doi"] or "", "entry": w["entry"], "cited_by": []}
            works.append(hit)
        hit["doi"], hit["title"] = hit["doi"] or w["doi"] or "", hit["title"] or w["title"]
        if doi:
            by_key.setdefault(("doi", doi), hit)
        if title:
            by_key.setdefault(name, hit)
        if all(c["id"] != src["id"] for c in hit["cited_by"]):
            hit["cited_by"].append({k: src[k] for k in ("id", "slug", "title")})

    unread = []
    for s in sources:
        raw = safe_child(ws.source_dir(s["id"], s["kind"]), "raw.md")
        found = _cited(str(raw), raw.stat().st_mtime_ns) if raw.is_file() else ()
        if not found and s["parent_source_id"] is None:
            unread.append({k: s[k] for k in ("id", "slug", "title")})
        for w in found:
            add(w, s)
    # Works behind cited claims, also where the reference list could not be read.
    by_id = {s["id"]: s for s in sources}
    for r in ws.db.conn.execute(
        "SELECT DISTINCT w.*, i.source_id AS citing FROM works w JOIN items i ON i.about_work_id = w.id "
        "WHERE w.matched_source_id IS NULL AND i.source_id IS NOT NULL AND i.retracted = 0 AND i.check_state != 'rejected'"
    ):
        if r["citing"] in by_id:
            add({"title": r["title"], "authors": json.loads(r["authors_json"]), "year": r["year"], "doi": r["doi"], "entry": r["reference_text"]}, by_id[r["citing"]])
    works.sort(key=lambda w: (-len(w["cited_by"]), -(w["year"] or 0), w["title"]))
    return {"works": works[:200], "total": len(works), "papers": len(sources), "unread": unread}

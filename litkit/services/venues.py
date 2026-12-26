"""Offline venue/conference extraction and canonicalization for paper ingestion and filtering."""
from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

_JOURNAL_CTX = r"(?:\s*(?:,?\s*(?:vol(?:ume)?\.?\s*\d+|no\.?\s*\d+|issue\s*\d+|\d{2,4}\b|\(\s*(?:19|20)\d{2}\s*\))|\s*\|\s*(?:vol|\d|\w)))"

# Ordered (pattern, canonical_name) rules for peer-reviewed venues (prioritized over preprints).
# More specific patterns appear before general ones (e.g. Nature Machine Intelligence before Nature).
_PEER_REVIEWED_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # AI / ML
    (re.compile(r"\b(?:neurips|nips)\b|advances\s+in\s+neural\s+information\s+processing\s+systems|neural\s+information\s+processing\s+systems", re.I), "NeurIPS"),
    (re.compile(r"\bicml\b|international\s+conference\s+on\s+machine\s+learning", re.I), "ICML"),
    (re.compile(r"\biclr\b|international\s+conference\s+on\s+learning\s+representations", re.I), "ICLR"),
    (re.compile(r"\baaai\b|(?<!\binternational\s)\bconference\s+on\s+artificial\s+intelligence\b(?!\s+(?:in|for|and)\b)", re.I), "AAAI"),
    (re.compile(r"\bijcai\b|international\s+joint\s+conference\s+on\s+artificial\s+intelligence", re.I), "IJCAI"),
    (re.compile(r"\baistats\b|artificial\s+intelligence\s+and\s+statistics", re.I), "AISTATS"),
    (re.compile(r"\buai\b|uncertainty\s+in\s+artificial\s+intelligence", re.I), "UAI"),
    (re.compile(r"\bcolt\b|conference\s+on\s+learning\s+theory", re.I), "COLT"),
    (re.compile(r"\bjmlr\b|journal\s+of\s+machine\s+learning\s+research", re.I), "JMLR"),
    (re.compile(r"\btmlr\b|transactions\s+on\s+machine\s+learning\s+research", re.I), "TMLR"),
    (re.compile(r"\bsigkdd\b|\bkdd\b|knowledge\s+discovery\s+and\s+data\s+mining", re.I), "KDD"),
    (
        re.compile(
            r"\bthewebconf\b"
            r"|the\s+web\s+conference"
            r"|international\s+world\s+wide\s+web\s+conference"
            r"|(?<![/.])\bwww\b(?!\.)(?=\s*(?:,?\s*['’]?\d{2,4}\b|conference|proceedings|$))",
            re.I,
        ),
        "WWW",
    ),
    # NLP
    (re.compile(r"\btacl\b|transactions\s+of\s+the\s+association\s+for\s+computational\s+linguistics", re.I), "TACL"),
    (re.compile(r"\bemnlp\b|empirical\s+methods\s+in\s+natural\s+language\s+processing", re.I), "EMNLP"),
    (re.compile(r"\bnaacl\b|north\s+american\s+chapter\s+of\s+the\s+association\s+for\s+computational\s+linguistics", re.I), "NAACL"),
    (re.compile(r"\beacl\b|european\s+chapter\s+of\s+the\s+association\s+for\s+computational\s+linguistics", re.I), "EACL"),
    (re.compile(r"\bcoling\b|international\s+conference\s+on\s+computational\s+linguistics", re.I), "COLING"),
    (re.compile(r"\blrec\b|language\s+resources\s+and\s+evaluation", re.I), "LREC"),
    (
        re.compile(
            r"\bacl\b(?=\s*(?:,?\s*['’]?\d{2,4}\b|conference|findings|proceedings|workshop|$)|[-/][a-z]+\s*['’]?\d{2,4}\b)"
            r"|association\s+for\s+computational\s+linguistics",
            re.I,
        ),
        "ACL",
    ),
    # Computer Vision
    (re.compile(r"\bcvpr\b|computer\s+vision\s+and\s+pattern\s+recognition", re.I), "CVPR"),
    (re.compile(r"\biccv\b|international\s+conference\s+on\s+computer\s+vision", re.I), "ICCV"),
    (re.compile(r"\beccv\b|european\s+conference\s+on\s+computer\s+vision", re.I), "ECCV"),
    (re.compile(r"\bwacv\b|winter\s+conference\s+on\s+applications\s+of\s+computer\s+vision", re.I), "WACV"),
    (re.compile(r"\btpami\b|\bpami\b|transactions\s+on\s+pattern\s+analysis\s+and\s+machine\s+intelligence", re.I), "IEEE TPAMI"),
    (re.compile(r"\bijcv\b|international\s+journal\s+of\s+computer\s+vision", re.I), "IJCV"),
    # HCI / CSCW / Fairness
    (re.compile(r"\btochi\b|transactions\s+on\s+computer[- ]human\s+interaction", re.I), "TOCHI"),
    (re.compile(r"\bcscw\b|computer[- ]supported\s+cooperative\s+work", re.I), "CSCW"),
    (re.compile(r"\buist\b|user\s+interface\s+software\s+and\s+technology", re.I), "UIST"),
    (re.compile(r"\bfacct\b|fairness,?\s+accountability,?\s+and\s+transparency", re.I), "FAccT"),
    (re.compile(r"\bimwut\b|interactive,?\s+mobile,?\s+wearable\s+and\s+ubiquitous\s+technologies", re.I), "IMWUT"),
    (re.compile(r"\biui\b|intelligent\s+user\s+interfaces", re.I), "IUI"),
    (re.compile(r"\bdis\b(?=\s*['’]?\d{2,4}\b)|designing\s+interactive\s+systems", re.I), "DIS"),
    (re.compile(r"\bchi\b(?=\s*['’]?\d{2,4}\b|\s+conference|\s+extended|\s+proceedings|,|\s*$)|human\s+factors\s+in\s+computing\s+systems", re.I), "CHI"),
    (re.compile(r"\bpacm\s*hci\b|proceedings\s+of\s+the\s+acm\s+on\s+human[- ]computer\s+interaction", re.I), "PACM HCI"),
    # Software Engineering & PL
    (re.compile(r"\btosem\b|transactions\s+on\s+software\s+engineering\s+and\s+methodology", re.I), "ACM TOSEM"),
    (re.compile(r"\bieee\s+tse\b|\btse\b(?=\s*['’]?\d{2,4}\b|\s*$)|transactions\s+on\s+software\s+engineering", re.I), "IEEE TSE"),
    (re.compile(r"\bicse\b|international\s+conference\s+on\s+software\s+engineering", re.I), "ICSE"),
    (re.compile(r"\besec/?fse\b|\bfse\b(?=\s*['’]?\d{2,4}\b|\s*$)|foundations\s+of\s+software\s+engineering", re.I), "FSE"),
    (re.compile(r"\base\b(?=\s*['’]?\d{2,4}\b|\s*$)|automated\s+software\s+engineering", re.I), "ASE"),
    (re.compile(r"\bissta\b|international\s+symposium\s+on\s+software\s+testing\s+and\s+analysis", re.I), "ISSTA"),
    (re.compile(r"\bmsr\b(?=\s*['’]?\d{2,4}\b|\s*$)|mining\s+software\s+repositories", re.I), "MSR"),
    (re.compile(r"\boopsla\b|object[- ]oriented\s+programming,?\s+systems,?\s+languages", re.I), "OOPSLA"),
    (re.compile(r"\bpldi\b|programming\s+language\s+design\s+and\s+implementation", re.I), "PLDI"),
    (re.compile(r"\bpopl\b|principles\s+of\s+programming\s+languages", re.I), "POPL"),
    # Systems / Security / Networking / Databases
    (re.compile(r"\bsosp\b|symposium\s+on\s+operating\s+systems\s+principles", re.I), "SOSP"),
    (re.compile(r"\bosdi\b|operating\s+systems\s+design\s+and\s+implementation", re.I), "OSDI"),
    (re.compile(r"\bnsdi\b|networked\s+systems\s+design\s+and\s+implementation", re.I), "NSDI"),
    (re.compile(r"\bsigcomm\b", re.I), "SIGCOMM"),
    (re.compile(r"\beurosys\b", re.I), "EuroSys"),
    (re.compile(r"\busenix\s+security\b|usenix\s+security\s+symposium", re.I), "USENIX Security"),
    (re.compile(r"\busenix\s+atc\b", re.I), "USENIX ATC"),
    (re.compile(r"\b(?:acm\s+)?ccs\b(?=\s*['’]?\d{2,4}\b|\s*$)|computer\s+and\s+communications\s+security", re.I), "CCS"),
    (re.compile(r"\bieee\s+(?:symposium\s+on\s+security\s+and\s+privacy|s&p)\b", re.I), "IEEE S&P"),
    (re.compile(r"\bndss\b|network\s+and\s+distributed\s+system\s+security", re.I), "NDSS"),
    (re.compile(r"\bpvldb\b|\bvldb\b|very\s+large\s+data\s+bases", re.I), "VLDB"),
    (re.compile(r"\bsigmod\b|(?:acm\s+)?(?:sigmod\s+)?(?:international\s+)?conference\s+on\s+management\s+of\s+data\b", re.I), "SIGMOD"),
    (re.compile(r"\bicde\b|international\s+conference\s+on\s+data\s+engineering", re.I), "ICDE"),
    (re.compile(r"\bpods\b(?=\s*['’]?\d{2,4}\b|\s*$)|principles\s+of\s+database\s+systems", re.I), "PODS"),
    (re.compile(r"\basplos\b|architectural\s+support\s+for\s+programming\s+languages", re.I), "ASPLOS"),
    (re.compile(r"\bisca\b(?=\s*['’]?\d{2,4}\b|\s*$)|international\s+symposium\s+on\s+computer\s+architecture", re.I), "ISCA"),
    (re.compile(r"\bhpca\b(?=\s*['’]?\d{2,4}\b|\s*$)|high[- ]performance\s+computer\s+architecture", re.I), "HPCA"),
    (re.compile(r"\bsigir\b|research\s+and\s+development\s+in\s+information\s+retrieval", re.I), "SIGIR"),
    (re.compile(r"\brecsys\b|conference\s+on\s+recommender\s+systems", re.I), "RecSys"),
    # Multidisciplinary & Medical / Science journals
    (re.compile(r"\bnature\s+machine\s+intelligence\b", re.I), "Nature Machine Intelligence"),
    (re.compile(r"\bnature\s+communications\b", re.I), "Nature Communications"),
    (re.compile(r"\bnature\s+methods\b", re.I), "Nature Methods"),
    (re.compile(r"\bnature\s+biotechnology\b", re.I), "Nature Biotechnology"),
    (re.compile(r"\bnature\s+medicine\b", re.I), "Nature Medicine"),
    (re.compile(r"\bscience\s+advances\b", re.I), "Science Advances"),
    (re.compile(r"\bscience\s+robotics\b", re.I), "Science Robotics"),
    (re.compile(r"(?<![/.])\bpnas\b(?!\.[a-z])|proceedings\s+of\s+the\s+national\s+academy\s+of\s+sciences", re.I), "PNAS"),
    (re.compile(r"\bplos\s+one\b", re.I), "PLOS ONE"),
    (re.compile(r"\bscientific\s+reports\b", re.I), "Scientific Reports"),
    (re.compile(r"\bnew\s+england\s+journal\s+of\s+medicine\b|\bnejm\b", re.I), "NEJM"),
    (re.compile(r"\bthe\s+lancet\b|\blancet\b", re.I), "The Lancet"),
    (re.compile(r"\bjama\b|journal\s+of\s+the\s+american\s+medical\s+association", re.I), "JAMA"),
    (re.compile(r"\bbmj\b|british\s+medical\s+journal", re.I), "BMJ"),
    (re.compile(rf"(?<![/.@-])\bnature\b{_JOURNAL_CTX}", re.I), "Nature"),
    (re.compile(rf"(?<![/.@-])\bscience\b{_JOURNAL_CTX}", re.I), "Science"),
    (re.compile(rf"(?<![/.@-])\bcell\b{_JOURNAL_CTX}", re.I), "Cell"),
)

# Preprint servers (checked only after peer-reviewed venues).
_PREPRINT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\barxiv(?:\s*:\s*\d{4}\.\d{4,5}|\s+preprint)?\b", re.I), "arXiv"),
    (re.compile(r"\bbiorxiv\b", re.I), "bioRxiv"),
    (re.compile(r"\bmedrxiv\b", re.I), "medRxiv"),
    (re.compile(r"\bssrn\b", re.I), "SSRN"),
)

_VENUE_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = _PEER_REVIEWED_PATTERNS + _PREPRINT_PATTERNS
_PREPRINT_NAMES = frozenset({"arXiv", "bioRxiv", "medRxiv", "SSRN"})
_AMBIGUOUS_JOURNAL_NAMES = frozenset({"Nature", "Science", "Cell"})
_JOURNAL_STRICT_CANONS = frozenset({
    "The Lancet", "JAMA", "BMJ", "NEJM", "Nature", "Science", "Cell",
    "PNAS", "PLOS ONE", "Scientific Reports",
})
_WORKSHOP_RE = re.compile(r"\bworkshops?\b", re.I)
_ALLOWED_RESIDUAL_WORDS = frozenset({
    "the", "of", "on", "in", "at", "for", "to", "and", "as", "a", "an", "by",
    "proceedings", "proc", "published", "accepted", "appearing", "appear",
    "conference", "paper", "symposium", "annual", "international", "intl",
    "acm", "ieee", "cvf", "usenix", "siam", "aaai", "findings", "extended",
    "abstracts", "companion", "track", "oral", "poster", "spotlight", "main",
    "vol", "volume", "no", "issue", "p", "pp", "page", "pages", "part",
    "jan", "january", "feb", "february", "mar", "march", "apr", "april",
    "may", "jun", "june", "jul", "july", "aug", "august", "sep", "sept",
    "september", "oct", "october", "nov", "november", "dec", "december",
    "preprint", "arxiv", "biorxiv", "medrxiv", "ssrn", "copyright", "doi",
    "issn", "isbn", "online", "edition", "series", "advances", "transactions",
    "journal", "thirty", "twenty", "first", "second", "third", "fourth",
    "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh",
    "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth",
    "seventeenth", "eighteenth", "nineteenth",
})
_JOURNAL_TAIL_META_RE = re.compile(
    r"^(?:vol(?:ume)?|no|issue|pp?|pages?|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|"
    r"copyright|doi|issn|isbn|arxiv|preprint|online|published|accepted|usa|uk)$",
    re.I,
)
_PREPRINT_PARENS_RE = re.compile(r"\(\s*(?:arxiv|biorxiv|medrxiv|ssrn)[^)]*\)", re.I)
_STANDALONE_JOURNAL_MAP = {"nature": "Nature", "science": "Science", "cell": "Cell"}
_DISALLOWED_JOURNAL_PREV = frozenset({
    "computer", "data", "information", "social", "life", "political",
    "cognitive", "natural", "biological", "medical", "environmental",
    "materials", "health", "earth", "climate", "physical", "applied",
    "behavioral", "behavioural", "management", "decision", "network",
    "web", "food", "soil", "plant", "animal", "marine", "forensic",
    "library", "actuarial", "planetary", "neuro", "nano", "bio",
    "of", "in", "for", "and", "the", "a", "an", "by", "on", "to", "with", "from", "its", "their", "our", "human",
    "t", "b", "nk", "stem", "single", "live", "dead", "fuel", "solar", "load", "unit", "grid", "blood", "cancer", "tumor", "immune", "host", "cell",
})
_PREV_WORD_RE = re.compile(r"([A-Za-z]+)\s+$")
_PUB_IN_BEFORE_RE = re.compile(r"\b(?:published|accepted|appearing|appear|featured)\s+in\s+$", re.I)

_VENUE_LINE_RE = re.compile(
    r"(?:published\s+(?:as\s+a\s+conference\s+paper\s+)?(?:at|in)|accepted\s+(?:at|to|for|in)|"
    r"to\s+appear\s+in|appearing\s+in|proceedings\s+of(?:\s+the)?|in\s+proceedings\s+of(?:\s+the)?|"
    r"(?:ieee|acm)\s+transactions\s+on|journal\s+of)\s+([^\n|;]{3,140})",
    re.I,
)
_BODY_START_RE = re.compile(
    r"^(?:#+\s*)?(?:abstract(?:\b|[-—:.])|keywords?\s*[:—-]|(?:1\.?|i\.?)\s+introduction\b|introduction\s*$|summary\s*[:—-]?$)",
    re.I,
)
_VENUE_PREFIX_OK_RE = re.compile(
    r"^(?:(?:©|copyright|preprint\.?|accepted\.?|to\s+appear\.?|in\s*:?|note\s*:?|\(?\d{4}\)?|[•·|—–\-:;,\s])+)?$",
    re.I,
)
_VENUE_CONNECTORS = frozenset({
    "of", "on", "in", "for", "to", "and", "or", "the", "at", "a", "an", "with", "by", "via",
    "de", "la", "le", "les", "des", "du", "et", "der", "die", "das", "und", "für", "fur",
})
_BOILERPLATE_PREFIX_RE = re.compile(
    r"^(?:in(?:\s*:\s*|\s+)|published\s+(?:as\s+a\s+conference\s+paper\s+)?(?:at|in)\s+|"
    r"accepted\s+(?:at|to|for|in)\s+|to\s+appear\s+in\s+|appearing\s+in\s+|"
    r"(?:in\s+)?proceedings\s+of\s+(?:the\s+)?|proc\.?\s+(?:of\s+)?(?:the\s+)?)",
    re.I,
)
_ORDINAL_YEAR_RE = re.compile(
    r"\b(?:\d{1,2}(?:st|nd|rd|th)|(?:19|20)\d{2}|['’]\d{2})\b",
    re.I,
)
_TRAILING_META_RE = re.compile(
    r"(?:,?\s*(?:vol(?:ume)?\.?\s*\d+|no\.?\s*\d+|issue\s*\d+|\bpp?\.?\s*\d[\d–-]*|\bpages?\s*\d[\d–-]*|"
    r"(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:[-–]\d{1,2})?|"
    r"©.*|copyright.*|doi\s*:.*|issn\s*:.*|isbn\s*:.*)).*$",
    re.I,
)


def _fold_key(val: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(val or "").lower()).strip()


def _residual_ok(text: str, pat: re.Pattern[str], canon: str) -> bool:
    """Ensure no extra substantive words surround a matched venue (prevents merging sister journals or title hits)."""
    cleaned = _PREPRINT_PARENS_RE.sub(" ", text)
    # Remove every occurrence of the matched pattern BEFORE stripping trailing metadata (so _JOURNAL_CTX matches)
    residual = pat.sub(" ", cleaned)
    residual = _TRAILING_META_RE.sub("", residual)
    residual = _BOILERPLATE_PREFIX_RE.sub("", residual)
    residual = _ORDINAL_YEAR_RE.sub(" ", residual)
    words = [w.lower() for w in re.findall(r"[A-Za-z]+", residual)]
    if canon in _JOURNAL_STRICT_CANONS:
        allowed = {"the", "vol", "volume", "no", "issue", "p", "pp", "page", "pages", "in", "published", "accepted"}
        return all(w in allowed for w in words)
    return all(w in _ALLOWED_RESIDUAL_WORDS for w in words)


def _match_pattern(pat: re.Pattern[str], canon: str, text: str, *, strict_residual: bool = False) -> re.Match[str] | None:
    if canon not in _PREPRINT_NAMES and _WORKSHOP_RE.search(text):
        return None
    matches = list(pat.finditer(text))
    if not matches:
        return None
    for m in matches:
        if canon in _AMBIGUOUS_JOURNAL_NAMES:
            prefix = text[: m.start()]
            if prefix and prefix[-1] in "/.@-":
                continue
            pm = _PREV_WORD_RE.search(prefix)
            if pm:
                prev_word = pm.group(1).lower()
                if prev_word in _DISALLOWED_JOURNAL_PREV:
                    if not (prev_word == "in" and _PUB_IN_BEFORE_RE.search(prefix)):
                        continue
        if canon in _JOURNAL_STRICT_CANONS:
            # Reject sister journals such as "The Lancet Psychiatry", "JAMA Network Open", "BMJ Open"
            tail = text[m.end() :].lstrip(" ,.;:-–—")
            tm = re.match(r"([A-Za-z]+)", tail)
            if tm and not _JOURNAL_TAIL_META_RE.match(tm.group(1)):
                continue
        if strict_residual and canon not in _PREPRINT_NAMES:
            # Check the segment (split by | or •) containing this match
            seg = next((sm.group(0) for sm in re.finditer(r"[^|•·]+", text) if sm.start() <= m.start() < sm.end()), text)
            if not _residual_ok(seg, pat, canon):
                continue
        return m
    return None


def _matches_known_peer_venue(text: str, existing_map: dict[str, str]) -> str:
    clean = " ".join(str(text or "").split()).strip(" ,.;:-–—|")
    if not clean:
        return ""
    if standalone := _STANDALONE_JOURNAL_MAP.get(clean.lower()):
        return standalone
    for pat, canon in _PEER_REVIEWED_PATTERNS:
        if _match_pattern(pat, canon, clean, strict_residual=True):
            return canon
    fk = _fold_key(clean)
    if fk and fk in existing_map:
        return existing_map[fk]
    trimmed = _ORDINAL_YEAR_RE.sub(" ", _TRAILING_META_RE.sub("", _BOILERPLATE_PREFIX_RE.sub("", clean)))
    trimmed = " ".join(re.sub(r"\(\s*\)", "", trimmed).split()).strip(" ,.;:-–—|()")
    if not trimmed:
        return ""
    if standalone := _STANDALONE_JOURNAL_MAP.get(trimmed.lower()):
        return standalone
    for pat, canon in _PEER_REVIEWED_PATTERNS:
        if _match_pattern(pat, canon, trimmed, strict_residual=True):
            return canon
    tk = _fold_key(trimmed)
    if tk and tk in existing_map:
        return existing_map[tk]
    return ""


def _is_plausible_generic_venue(m: re.Match[str], line: str, canon: str) -> bool:
    """Reject mid-sentence abstract/body prose clauses captured by `_VENUE_LINE_RE`."""
    prefix = line[: m.start()].strip()
    if prefix:
        prefix_ok = (
            prefix[-1] in "|•·;:—–"
            or bool(_VENUE_PREFIX_OK_RE.match(prefix))
            or prefix.lower().startswith(("©", "copyright", "preprint"))
        )
        if not prefix_ok:
            return False
    tail = _ORDINAL_YEAR_RE.sub(" ", _TRAILING_META_RE.sub("", m.group(1)))
    if not re.search(r"[A-Za-z]{2,}", tail):
        return False
    if not canon or len(canon) < 3 or len(canon) > 120 or ". " in canon or _BOILERPLATE_PREFIX_RE.match(canon):
        return False
    words = [w.strip("()[]\"'.,;:-–—") for w in canon.split()]
    words = [w for w in words if w]
    if not words or len(words) > 16:
        return False
    first_ok = any(c.isupper() for c in words[0]) or (
        words[0].lower() == "the" and len(words) >= 2 and any(c.isupper() for c in words[1])
    )
    if not first_ok:
        return False
    content = [w for w in words if w.lower() not in _VENUE_CONNECTORS and any(c.isalpha() for c in w)]
    if not content:
        return False
    titled = sum(1 for w in content if any(c.isupper() for c in w))
    return (titled / len(content)) >= 0.7


def normalize_venue(raw: str, *, existing_venues: Iterable[str] = ()) -> str:
    """Canonicalize a conference/journal string offline (aliases -> existing workspace venues -> cleaned text)."""
    clean = " ".join(str(raw or "").split()).strip(" ,.;:-–—|")
    if not clean:
        return ""

    # 1. Exact/alias match against built-in canonical conference & journal table (peer-reviewed before preprints)
    if standalone := _STANDALONE_JOURNAL_MAP.get(clean.lower()):
        return standalone
    for pat, canon in _VENUE_PATTERNS:
        if _match_pattern(pat, canon, clean, strict_residual=True):
            return canon

    # 2. Match against existing canonical venues in workspace (case/punctuation-insensitive)
    existing_map = {_fold_key(v): v.strip() for v in existing_venues if str(v or "").strip()}
    fk = _fold_key(clean)
    if fk and fk in existing_map:
        return existing_map[fk]

    # 3. Clean generic venue string: strip proceedings/published prefixes, years, ordinals, vol/pp
    trimmed = _BOILERPLATE_PREFIX_RE.sub("", clean)
    trimmed = _TRAILING_META_RE.sub("", trimmed)
    trimmed = _ORDINAL_YEAR_RE.sub(" ", trimmed)
    trimmed = re.sub(r"\(\s*\)", "", trimmed)
    trimmed = " ".join(trimmed.split()).strip(" ,.;:-–—|()")

    if not trimmed:
        return clean[:120]

    # Re-check aliases & existing workspace venues after cleaning
    if standalone := _STANDALONE_JOURNAL_MAP.get(trimmed.lower()):
        return standalone
    for pat, canon in _VENUE_PATTERNS:
        if _match_pattern(pat, canon, trimmed, strict_residual=True):
            return canon
    tk = _fold_key(trimmed)
    if tk and tk in existing_map:
        return existing_map[tk]

    return trimmed[:120]


def extract_venue_from_text(
    text: str,
    *,
    pdf_meta: dict[str, Any] | None = None,
    existing_venues: Iterable[str] = (),
    title: str = "",
) -> tuple[str, str]:
    """Deterministically extract `(canonical_venue, raw_venue)` from page-1 text and PDF metadata."""
    raw_text = str(text or "")
    if not raw_text.strip():
        return "", ""

    dehyph = re.sub(r"[-\u2010\u2011\u2012\u2043]\s*\n\s*", "", raw_text)
    lines = [" ".join(ln.split()) for ln in dehyph.splitlines() if ln.strip()]

    # Stop scanning top lines once Abstract/Introduction begins; still keep bottom footer lines.
    body_idx = next((i for i, ln in enumerate(lines) if _BODY_START_RE.match(ln)), len(lines))
    header_slice = lines[: min(20, body_idx)]
    if body_idx < len(lines):
        footer_start = max(body_idx + 1, len(lines) - 12)
        footer_slice = [ln for ln in lines[footer_start:] if not _BODY_START_RE.match(ln)]
    else:
        footer_slice = lines[-12:] if len(lines) > 32 else []

    title_key = _fold_key(title)

    def _is_title_line(ln: str) -> bool:
        if not title_key or len(title_key) < 4:
            return False
        lk = _fold_key(ln)
        return bool(lk and len(lk) >= 4 and (lk in title_key or title_key in lk))

    seen_lines: set[str] = set()
    ordered_lines: list[str] = []
    for ln in header_slice + footer_slice:
        if len(ln) > 220 or ln in seen_lines:
            continue
        seen_lines.add(ln)
        ordered_lines.append(ln)

    existing_map = {_fold_key(v): v.strip() for v in existing_venues if str(v or "").strip()}
    preprint_fallback: tuple[str, str] | None = None
    generic_fallback: tuple[str, str] | None = None

    # 1. Explicit publication statements matching known peer-reviewed or existing workspace venues first
    for ln in ordered_lines:
        if _is_title_line(ln):
            continue
        if m := _VENUE_LINE_RE.search(ln):
            raw_cand = m.group(0).strip(" ,.;:-–—|")[:180]
            known = _matches_known_peer_venue(raw_cand, existing_map)
            if known:
                return known, raw_cand
            canon = normalize_venue(raw_cand, existing_venues=existing_venues)
            if canon in _PREPRINT_NAMES:
                if preprint_fallback is None:
                    preprint_fallback = (canon, raw_cand)
            elif canon and generic_fallback is None and _is_plausible_generic_venue(m, ln, canon):
                generic_fallback = (canon, raw_cand)

    # 2. Known peer-reviewed venue patterns directly in short header/footer lines (never preempted by generic prose)
    for ln in ordered_lines:
        if _is_title_line(ln):
            continue
        for pat, canon in _PEER_REVIEWED_PATTERNS:
            if m := _match_pattern(pat, canon, ln, strict_residual=True):
                raw_cand = ln[:180] if len(ln) <= 120 else m.group(0).strip()
                return canon, raw_cand

    # 3. Plausible generic publication statement (e.g. "Proceedings of the Workshop on ...", "Journal of ...")
    if generic_fallback is not None:
        return generic_fallback

    if preprint_fallback is not None:
        return preprint_fallback

    # 4. Preprint servers
    for ln in ordered_lines:
        if _is_title_line(ln):
            continue
        for pat, canon in _PREPRINT_PATTERNS:
            if m := _match_pattern(pat, canon, ln):
                raw_cand = ln[:180] if len(ln) <= 120 else m.group(0).strip()
                return canon, raw_cand

    # 5. Check PDF metadata fields (subject/keywords) only if printed in page text
    meta = pdf_meta if isinstance(pdf_meta, dict) else {}
    low_text = dehyph.lower()
    for key in ("subject", "keywords"):
        val = " ".join(str(meta.get(key) or "").split()).strip()
        if not val or len(val) > 180:
            continue
        for pat, canon in _VENUE_PATTERNS:
            if _match_pattern(pat, canon, val, strict_residual=True) and (
                canon.lower() in low_text or _match_pattern(pat, canon, dehyph)
            ):
                return canon, val

    return "", ""

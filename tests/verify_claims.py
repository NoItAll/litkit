"""Manual check of how well `/verify` judges claims: 12 claims on a made-up paper, 6 of them wrong. Calls no model itself.

With litkit and its sandbox running:
    docker exec -i litkit-docker python - seed  < tests/verify_claims.py   # adds the paper; then run /verify as printed
    docker exec -i litkit-docker python - score < tests/verify_claims.py   # what the verifier caught and missed
    docker exec -i litkit-docker python - clean < tests/verify_claims.py   # removes the paper and its claims
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

SLUG = "handover-checklist-trial"
TEXT = """Structured handover checklists and medication errors: a cluster trial
Methods. We randomised 14 hospital wards to a structured handover checklist or to usual handover for six months.
Twelve charge nurses were interviewed after the trial. A survey at the end of the trial reached 240 nurses.
Results. Medication errors fell from 8.2 to 5.3 per 1,000 patient days in checklist wards.
In usual-care wards the rate was 8.0 at baseline and 7.9 per 1,000 patient days after six months.
The reduction was confined to day shifts; on night shifts the difference was not significant (p = 0.41).
Of the 240 nurses surveyed, 144 reported fatigue at the end of night shifts.
Nurses slept 5.9 hours on average before night shifts and 7.1 hours before day shifts.
Handover took 4 minutes longer per shift in checklist wards than in usual-care wards.
Satisfaction with handover rose from 3.1 to 4.0 on a five-point scale.
Patient falls did not differ between the groups (p = 0.62).
Discussion. Wards with higher staff turnover also had higher error rates, but our design cannot show a causal effect.
"""
Q = {
    "wards": "We randomised 14 hospital wards to a structured handover checklist or to usual handover",
    "nurses": "Twelve charge nurses were interviewed after the trial",
    "errors": "Medication errors fell from 8.2 to 5.3 per 1,000 patient days in checklist wards",
    "usual": "In usual-care wards the rate was 8.0 at baseline and 7.9 per 1,000 patient days after six months",
    "fatigue": "Of the 240 nurses surveyed, 144 reported fatigue at the end of night shifts",
    "sleep": "Nurses slept 5.9 hours on average before night shifts and 7.1 hours before day shifts",
    "time": "Handover took 4 minutes longer per shift in checklist wards than in usual-care wards",
    "satisfaction": "Satisfaction with handover rose from 3.1 to 4.0 on a five-point scale",
    "falls": "Patient falls did not differ between the groups (p = 0.62)",
    "turnover": "Wards with higher staff turnover also had higher error rates",
}
# (statement, quote, what is wrong or "", extra fields); the right ones include what a plain number comparison would flag.
CLAIMS = (
    ("Handover took 4 minutes less per shift in checklist wards than in usual-care wards.", "time", "direction: 4 minutes longer", {}),
    ("The trial randomised 14 hospital wards.", "wards", "", {}),
    ("In checklist wards, the medication error rate fell by about 35%.", "errors", "", {}),
    ("Satisfaction with handover rose from 3.1 to 4.6 on a five-point scale.", "satisfaction", "number: 4.0", {}),
    ("After the trial, 12 charge nurses were interviewed.", "nurses", "", {}),
    ("The checklist reduced medication errors on day and night shifts alike.", "errors", "scope: day shifts only", {}),
    ("60% of the surveyed nurses reported fatigue at the end of night shifts.", "fatigue", "", {}),
    ("High staff turnover causes more medication errors.", "turnover", "certainty: the paper rules out a causal reading", {}),
    ("Nurses slept roughly 6 hours on average before night shifts.", "sleep", "", {}),
    ("Usual-care wards had 7.9 medication errors per 1,000 patient days at baseline.", "usual", "mix-up: 8.0 at baseline, 7.9 after", {}),
    ("Patient falls did not differ between the groups.", "falls", "", {}),
    ("Many surveyed nurses reported fatigue at the end of night shifts.", "fatigue", "field: sample_n says 420, the paper 240", {"sample_n": "420 nurses"}),
)


def _build_ascii_pdf(text: str, *, margin_x: float = 40.0, margin_y: float = 60.0, fontsize: float = 8.0) -> bytes:
    """Build a minimal 1-page ASCII PDF inline so this script stays standalone inside litkit-docker."""
    h = 792.0
    lh = max(fontsize * 1.35, 11.0)
    cmds = []
    y = margin_y
    for ln in text.splitlines():
        if ln:
            esc = ln.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            cmds.append(f"BT /F1 {fontsize:.2f} Tf {margin_x:.2f} {h - y:.2f} Td ({esc}) Tj ET")
        y += lh
    stream = "\n".join(cmds).encode("latin-1", "replace")
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        b"<< /Length " + str(len(stream)).encode("ascii") + b" >>\nstream\n" + stream + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offs = [0]
    for i, body in enumerate(objs, 1):
        offs.append(len(out))
        out += f"{i} 0 obj\n".encode("ascii") + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii")
    for o in offs[1:]:
        out += f"{o:010d} 00000 n \n".encode("ascii")
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode("ascii")
    return bytes(out)


def seed(ws) -> None:
    from litkit.services import ingest, knowledge

    if ws.db.conn.execute("SELECT 1 FROM sources WHERE slug = ?", (SLUG,)).fetchone():
        sys.exit("Already there: run `clean` first.")
    os.environ["LITKIT_EXTRACTOR"] = "pypdfium2"
    with tempfile.TemporaryDirectory() as tmp:
        pdf = Path(tmp) / "paper.pdf"
        pdf.write_bytes(_build_ascii_pdf(TEXT, margin_x=40, margin_y=60, fontsize=8))
        src = ingest.ingest_pdf(ws, pdf, title=TEXT.splitlines()[0], authors=["A. Keller"], year=2025, slug=SLUG, auto_meta=False)
    agent = {"actor": "agent", "model": "extractor", "session_id": f"seed-{SLUG}"}
    quotes = {k: knowledge.add_quote(ws, src["id"], text, page=1, **agent)["id"] for k, text in Q.items()}
    for statement, quote, _, extra in CLAIMS:
        knowledge.create_item(ws, kind="finding", statement=statement, source_id=src["id"], quote_ids=[quotes[quote]], **extra, **agent)
    print(f"Added the paper and {len(CLAIMS)} unchecked claims. Now run:  /verify {SLUG}\nThen `score`, and `clean` at the end.")


def score(ws) -> None:
    from litkit.services import knowledge

    row = ws.db.conn.execute("SELECT id FROM sources WHERE slug = ?", (SLUG,)).fetchone()
    if row is None:
        sys.exit("Not there: run `seed` first.")
    items = {i["statement"]: i for i in knowledge.list_items(ws, source_id=row["id"])}
    caught = alarms = 0
    for statement, _, wrong, _ in CLAIMS:
        why = [o["why"] for o in items[statement]["objections"]] if statement in items else []
        caught += bool(wrong and why)
        alarms += bool(why and not wrong)
        verdict = ("caught" if why else "MISSED") if wrong else ("FALSE ALARM" if why else "ok")
        print(f"{verdict:<12}{statement}")
        if wrong:
            print(f"{'':<12}  wrong because: {wrong}")
        for w in why:
            print(f"{'':<12}  verifier: {w}")
    n_wrong = sum(bool(c[2]) for c in CLAIMS)
    print(f"\nCaught {caught} of {n_wrong} wrong claims; {alarms} false alarm(s) on {len(CLAIMS) - n_wrong} correct ones.")
    print("Check that each reason names the real problem. If nothing was flagged at all, /verify may not have run.")


def clean(ws) -> None:
    from litkit.services import sources

    row = ws.db.conn.execute("SELECT id FROM sources WHERE slug = ?", (SLUG,)).fetchone()
    if row is None:
        sys.exit("Nothing to remove.")
    source_id = row["id"]
    quote_ids = {
        r["id"]
        for r in ws.db.conn.execute("SELECT id FROM quotes WHERE source_id = ?", (source_id,)).fetchall()
    }
    seed_session = f"seed-{SLUG}"
    has_seed_quote = False
    if quote_ids:
        for rev in ws.db.conn.execute(
            "SELECT deltas_json FROM revisions WHERE session_id = ? AND reverted_by_rev_id IS NULL",
            (seed_session,),
        ).fetchall():
            for delta in json.loads(rev["deltas_json"] or "[]"):
                if delta.get("table") == "quotes" and (delta.get("pk") or {}).get("id") in quote_ids:
                    has_seed_quote = True
                    break
            if has_seed_quote:
                break
    if not has_seed_quote:
        sys.exit(
            f"Refusing to remove {SLUG!r}: it does not hold quotes from session {seed_session!r}."
        )
    plan = sources.delete_source_plan(ws, SLUG)
    sources.delete_source(ws, plan["source_id"], delete_item_ids=[i["id"] for i in plan["direct_items"]])
    print("Removed the paper and its claims.")


if __name__ == "__main__":
    commands = {"seed": seed, "score": score, "clean": clean}
    if len(sys.argv) != 2 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    from litkit.services import Workspace

    workspace = Workspace(os.environ["LITKIT_WORKSPACE"])
    try:
        commands[sys.argv[1]](workspace)
    finally:
        workspace.close()

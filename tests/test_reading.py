"""What to read next: reference lists in common styles, and works cited but missing from the library."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from litkit.services import Workspace, citations, ingest, knowledge, reading, sources
from tests._pdf_helpers import make_pdf

PARSE = [  # (entry, the title, year and DOI that parse() finds); title "" rather than a venue, place or volume
    ("Holick, M. F. (2007). Vitamin D deficiency. New England Journal of Medicine, 357(3), 266-281.", "Vitamin D deficiency", 2007, None),
    ("Kim, S. (2021). The 2020 census of widgets. Widget Journal, 3, 1-10.", "The 2020 census of widgets", 2021, None),
    ('Smith, J. (2020). The "widget" problem in screen readers. Widget J., 1, 2-3.', 'The "widget" problem in screen readers', 2020, None),
    ("Smith, J. (Ed.). (2020). Handbook of widget research. Springer.", "Handbook of widget research", 2020, None),
    ("Smith, J. and Jones, K. (2019) Widget detection in the wild. J. Widgets, 12(3), pp. 45-67.", "Widget detection in the wild", 2019, None),
    ("Smith, J. (2019) 'Widget detection in the wild', J. Widgets, 12(3), pp. 45-67.", "Widget detection in the wild", 2019, None),
    ('Smith, John. 2019. "Widget Detection in the Wild." J. Widgets 12 (3): 45–67.', "Widget Detection in the Wild", 2019, None),
    ("Smith, John. Widget Detection in Practice. Penguin, 2019.", "Widget Detection in Practice", 2019, None),
    ("Ashish Vaswani and Illia Polosukhin. 2017. Attention is all you need. In NeurIPS. 5998-6008.", "Attention is all you need", 2017, None),
    ("LeCun, Y., Bengio, Y. & Hinton, G. Deep learning. Nature 521, 436-444 (2015).", "Deep learning", 2015, None),
    ("Siegel, R. L. & Jemal, A. (2020). Cancer statistics, 2020. CA Cancer J. Clin., 70(1), 7-30.", "Cancer statistics, 2020", 2020, None),
    ("Levine, A. J. (1997). The role of p53 in cancer. Cell, 88(3), 323-331.", "The role of p53 in cancer", 1997, None),
    ("Boyd, D. (2012). Big Data. Inf. Commun. Soc., 15(5), 662-679.", "Big Data", 2012, None),
    ("Allcott, H. (2017). Fake News. J. Econ. Perspect., 31(2), 211-236.", "Fake News", 2017, None),
    ("Kim, S. (2020). Mortality in Korea, 2000-2010: a cohort study. Widget Med, 1, 1-2.",
     "Mortality in Korea, 2000-2010: a cohort study", 2020, None),
    ('Tandoc, E. (2018). "Fake news": A typology of definitions. Digit. J., 6(2), 137-153.', '"Fake news": A typology of definitions', 2018, None),
    ("Lee, A. (2018). Widgets in the 'wild': A field study. J W, 2, 3-4.", "Widgets in the 'wild': A field study", 2018, None),
    ('Lee, A. (2020). Widgets that say "no," and why. Widget J., 1, 2-3.', 'Widgets that say "no," and why', 2020, None),
    ("Smith J, Jones KL. Effect of aspirin on stroke risk. N Engl J Med. 2020;382(5):123-30. doi:10.1056/NEJMoa2000001.",
     "Effect of aspirin on stroke risk", 2020, "10.1056/NEJMoa2000001"),
    ("World Health Organization. Global report on widgets. Geneva: WHO; 2020.", "Global report on widgets", 2020, None),
    ("[5] A. Smith and B. Jones, Pattern Recognition Basics. New York: Springer, 2010.", "Pattern Recognition Basics", 2010, None),
    ("[7] K. He, X. Zhang, “Deep residual learning for image recognition,” in Proc. CVPR, 2016.",
     "Deep residual learning for image recognition", 2016, None),
    ('[8] K. He, "ResNets," in Proc. CVPR, 2016.', "ResNets", 2016, None),
    ("Müller, H./Schmidt, K. (2018): Widgets im Alltag, in: Z. Widgets 12 (3), S. 45–67.", "Widgets im Alltag", 2018, None),
    ("Müller, H. u. Schmidt, K. (2018): Widgets im Alltag. Berlin: Springer.", "Widgets im Alltag", 2018, None),
    ("Müller, Hans: Grundlagen der Widgetforschung. Berlin 2019.", "", 2019, None),
    ("Lee, A. (2020). Widget names. J. Widg. (doi:10.1000/abc123).", "Widget names", 2020, "10.1000/abc123"),
    ("Lee, A. (2020). Widget names. J. Widg. <https://doi.org/10.1000/abc123>.", "Widget names", 2020, "10.1000/abc123"),
    ("Lee, A. (2020). Widget names. J. Widg. https://doi.org/10.1000/ abc123", "Widget names", 2020, "10.1000/abc123"),
    ("Lee, A. (1997). Old widgets. J. Widg. https://doi.org/10.1002/(SICI)1097-4636(199709).", "Old widgets", 1997,
     "10.1002/(SICI)1097-4636(199709)")]
LISTS = {  # slug: title, a section, its text, the list's heading, pages of (indent or "b" = bold, line) in print layout
    "apa": ("APA Style Paper", "1 Introduction", "Widgets are studied widely in prior work.", "Reference List", [[
        (0, "Angstrom, J. (2024). Fast Widgets via Sparse Attention. Widget Journal, 3, 1-10."),  # a vault paper
        (0, "Kim, S., & Park, J. (2023). Kernel attention for user interface parsing. In Proceedings of the"),
        (18, "Symposium on User Interface Software (pp. 1-12). https://doi.org/10.1145/3586183.1234"),
        (0, "LeCun, Y., Bengio, Y. & Hinton, G. Deep learning. Nature 521, 436-444 (2015)."),
        (0, "Lee, A. (2020). Statins and widgets in older adults. Widget Medicine, 2, 3-4."),
        (0, "García Márquez, G. (2019). Widgets of solitude in practice. Widget Lit, 2, 5-9."),
        (0, "World Health Organization. (2021). Global report on widget safety. WHO.")],
        [(0, "Journal of Widget Research, Vol. 12, No. 3, 2021"), ("b", "Appendix A. Proofs of the main theorems"),
         (0, "We prove Theorem 1 on widgets for screen readers as Smith, J. (2020) did in 2019.")],
        [(0, "Moe, M. (2017). Appendix tables of widget counts per screen. Data, 1.")]]),
    "vanc": ("Vancouver Style Paper", "Literature", "Lee and Park (2019) found that statins help older adults.", "References and Notes", [[
        (0, "1. Smith J, Brown K. Effect of aspirin on stroke risk. N Engl J Med. 2020;382(5):123-30."),
        (0, "2. Lee A, Park TJ. Statins and dementia in older adults, a long title that wraps onto the"),
        (10, "next line. Lancet. 2019;380(2):55-60. doi:10.1056/NEJMoa1900002"),
        (0, "3. Kim S, Park J. Widget parsing in clinical software. JAMA. 2018;1:1-2.")],
        [(0, "4. Brown K. N Engl J Med. 2021;384:1-2."), (0, "5. Brown K. N Engl J Med. 2022;385:3-4."),
         (0, "6. Angstrom J. Widget J. 2024;3:1-10. Fast Widgets via Sparse Attention.")]]),
    "ieee": ("IEEE Style Paper", "2 Literature", "Smith, J. (2019) studied widgets in 2018 and 2019.", "R EFERENCES", [[
        (0, '[1] L. Chen, M. Rossi, "Accessible widgets for screen readers," IEEE Trans. HCI, vol. 2, 2021.'),
        (0, '[2] K. He, X. Zhang, S. Ren, and J. Sun, "Deep residual learning for image recognition," in Proc.'),
        (14, "IEEE Conf. Comput. Vis. Pattern Recognit., 2016, pp. 770-778."),
        (0, '[3] A. Vaswani et al., "Attention is all you need," in Proc. NeurIPS, 2017, pp. 5998-6008.'),
        (0, '[4] Y. LeCun, Y. Bengio, and G. Hinton, "Deep learning," Nature, vol. 521, pp. 436-444, 2015.'),
        (0, '[5] S. Kim and J. Park, "Kernel attention for UI parsing," in Proc. UIST, 2023, doi: 10.1145/'),
        (14, "3586183.1234.")],
        [(0, "[6] A. Smith and B. Jones, Pattern Recognition Basics. New York: Springer, 2010."),
         (0, '[7] K. He, "ResNets," in Proc. CVPR, 2016. [8] I. Goodfellow et al., "Generative adversarial'),
         (14, 'networks," Commun. ACM, vol. 63, 2020, doi: 10.1145/3422622.'),  # a vault paper
         (0, '[9] A. Radford, L. Metz, and S. Chintala, "Unsupervised representation learning with deep'),
         (14, 'convolutional generative adversarial networks," in Proc. ICLR, 2016.'),
         (0, '[10] M. Arjovsky, S. Chintala, and L. Bottou, "Wasserstein generative adversarial networks," in'),
         (14, "Proc. ICML, 2017, doi: 10.5555/3305381.3305404."),
         (0, '[11] J. Doe, "Old widget polymers," J. Biomed. Mater. Res., vol. 35, 1997, doi:'),
         (14, "10.1002/(SICI)1097-4636(199709)35:4<469::AID-JBM7>3.0.CO;2-F.")]]),
    "de": ("Ein deutsches Paper", "1 Einleitung", "Widgets in der Verwaltung.", "Literaturangaben", [[
        (0, "Müller, H. (2019): Grundlagen der Widgetforschung. Berlin: Springer."),
        (0, "Statistisches Bundesamt (2020): Fast Widgets via Sparse Attention. Wiesbaden: Destatis."),
        (0, "Schmidt, K. (2018): Widgets im Alltag der Verwaltung. Berlin: Springer."),
        (0, "Weber, M. u. Groß, L. (2017): Barrierefreie Widgets, in: Zeitschrift für Widgets 12 (3), S. 45-67."),
        (0, "Kim, S. (2023): Kernel attention for user interface parsing. Berlin: Springer. doi:10.5555/KIM.23"),
        (0, "Klein, P. (2016): Verwaltung und digitale Teilhabe. Wiesbaden: Springer VS."),
        (0, "Goodfellow, I., Bengio, Y. u. Courville, A. (2016): Deep learning. Cambridge: MIT Press.")]])}
LISTED = {  # slug: (title, year, DOI) of each entry its reference list gives
    "apa": [("Fast Widgets via Sparse Attention", 2024, None),
            ("Kernel attention for user interface parsing", 2023, "10.1145/3586183.1234"),  # joined: its DOI
            ("Deep learning", 2015, None), ("Statins and widgets in older adults", 2020, None),
            ("Widgets of solitude in practice", 2019, None), ("Global report on widget safety", 2021, None)],  # not the appendix
    "vanc": [("Effect of aspirin on stroke risk", 2020, None),
             ("Statins and dementia in older adults, a long title that wraps onto the next line", 2019, "10.1056/NEJMoa1900002"),
             ("Widget parsing in clinical software", 2018, None), ("", 2021, None), ("", 2022, None), ("", 2024, None)],
    "ieee": [("Accessible widgets for screen readers", 2021, None), ("Deep residual learning for image recognition", 2016, None),
             ("Attention is all you need", 2017, None), ("Deep learning", 2015, None),
             ("Kernel attention for UI parsing", 2023, "10.1145/3586183.1234"), ("Pattern Recognition Basics", 2010, None),
             ("ResNets", 2016, None), ("Generative adversarial networks", 2020, "10.1145/3422622"),
             ("Unsupervised representation learning with deep convolutional generative adversarial networks", 2016, None),
             ("Wasserstein generative adversarial networks", 2017, "10.5555/3305381.3305404"),
             ("Old widget polymers", 1997, "10.1002/(SICI)1097-4636(199709)35:4<469::AID-JBM7>3.0.CO;2-F")],
    "de": [("Grundlagen der Widgetforschung", 2019, None),
           ("Fast Widgets via Sparse Attention", 2020, None),
           ("Widgets im Alltag der Verwaltung", 2018, None),
           ("Barrierefreie Widgets", 2017, None), ("Kernel attention for user interface parsing", 2023, "10.5555/KIM.23"),
           ("Verwaltung und digitale Teilhabe", 2016, None), ("Deep learning", 2016, None)]}


def list_pdf(path, title, section, text, heading, pages):
    """A paper whose reference list is drawn line by line, as printed: even spacing, hanging indents."""
    page_specs = []
    for i, lines in enumerate(pages):
        y = 60
        items = []
        for size, t, dy in () if i else ((16, title, 30), (12, section, 16), (10, text, 30), (14, heading, 20)):
            items.append((72, y, t, size, False))
            y += dy
        for x, t in lines:
            y += 11
            items.append((72 + (0 if x == "b" else x), y, t, 9, x == "b"))
        page_specs.append({"items": items})
    make_pdf(path, page_specs, metadata={"title": title})


class TestReferences(unittest.TestCase):
    def test_parse(self) -> None:
        self.assertEqual([tuple(reading.parse(e).values()) for e, *_ in PARSE], [tuple(w) for _, *w in PARSE])

    def test_authors(self) -> None:
        for entry, want in (
            ("Müller, H. u. Schmidt, K. (2019). Widgets im Alltag. Berlin: Springer.", ["Müller, H.", "Schmidt, K."]),
            ("Smith J, Brown KL, Lee A. Sparse widgets. N Engl J Med. 2019;380:1-9.", ["Smith J", "Brown KL", "Lee A."]),
            ("Doe, J. et al. Widget benchmarks at scale. Nat. Mach. Intell. 5, 100-110 (2022).", ["Doe, J."]),
        ):
            self.assertEqual(reading.authors(entry), want)

    def test_lists_as_printed_in_pdfs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(Path(tmp) / "ws")
            self.addCleanup(ws.close)
            for slug, spec in LISTS.items():
                list_pdf(Path(tmp) / f"{slug}.pdf", *spec)
                src = ingest.ingest_pdf(ws, Path(tmp) / f"{slug}.pdf", title=spec[0], actor="human")
                found = reading.references((ws.source_dir(src["id"], "paper") / "raw.md").read_text())
                self.assertEqual([tuple(reading.parse(e).values()) for e in found], LISTED[slug], slug)

    def test_list_items_and_page_breaks(self) -> None:
        md = "# 5 Conclusion\n\nDone in 2020.\n\n## References and Notes\n\n- [1] Kim, S. (2021). Widgets in sum-\nmary form. J. W., 1, 2.\n- [2] Lee, A. (2020). Widget names. J. W.\n\n<!-- page 9 -->\n\n- [3] Roe, R. (2019). Widget grammars. P. L., 7.\n\n# Appendix\n\nMoe, M. (2017). Not a reference. D, 1."
        self.assertEqual([reading.parse(e)["title"] for e in reading.references(md)], ["Widgets in summary form", "Widget names", "Widget grammars"])
        _, bib = citations._split_body_and_bib("Text on widgets [1]. " * 10 + "\n\n" + md)
        self.assertEqual({k: v["year"] for k, v in citations._parse_bibliography(bib, "numbered").items()}, {"1": 2021, "2": 2020, "3": 2019})


KIM = "Kim, S., & Park, J. (2023). Kernel attention for user interface parsing. Proc. UIST, 1-12. https://doi.org/10.1145/3586183.1234"


class TestReadingList(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(Path(self._tmp.name) / "ws")
        self.addCleanup(self.ws.close)

    def _paper(self, name: str, refs: list[str], **meta) -> dict:
        path = Path(self._tmp.name) / f"{len(name)}-{name[:9]}.pdf"
        make_pdf(path, f"{name} says spacing helps.")
        src = ingest.ingest_pdf(self.ws, path, title=name, actor="human", **meta)
        raw = self.ws.source_dir(src["id"], "paper") / "raw.md"
        raw.write_text(raw.read_text() + ("\n\n# References\n\n" + "\n\n".join(refs) if refs else ""))
        return src

    def _works(self, **kw) -> list[tuple[str, int]]:
        return [(w["title"], len(w["cited_by"])) for w in reading.reading_list(self.ws, **kw)["works"]]

    def test_missing_works_most_cited_first(self) -> None:
        a = self._paper("Alpha study", [KIM, "Lee, A. (2020). Statins in older adults at home. W, 2, 3-4.", "Lee, A. (2015). Deep learning. N, 1, 2-3."])
        self._paper("Beta study", ["S. Kim and J. Park, \"Kernel attention for UI parsing,\" in Proc. UIST, 2023, doi: 10.1145/3586183.1234.", "Roe, R. (2019). Deep learning. MIT Press, 1.", "Alpha, A. (2020). Alpha study. J, 1, 2-3."])
        self._paper("Gamma study", [])
        self.assertEqual(self._works(), [("Kernel attention for user interface parsing", 2), ("Statins in older adults at home", 1), ("Deep learning", 1), ("Deep learning", 1)])
        self.assertEqual([p["title"] for p in reading.reading_list(self.ws)["unread"]], ["Gamma study"])
        sources.add_to_collection(self.ws, a["id"], "Care", actor="human")
        self.assertEqual(len(self._works(collection="Care")), 3)
        self._paper("Kernel Attention for User Interface Parsing", [])
        self.assertNotIn("Kernel attention for user interface parsing", dict(self._works()))

    def test_cited_works_count_and_are_linked_when_the_paper_arrives(self) -> None:
        a = self._paper("Alpha study", [])
        work = sources.add_work(self.ws, reference_text=KIM, title="Kernel attention for user interface parsing", authors=["Kim, S."], year=2023, actor="agent")
        qid = knowledge.add_quote(self.ws, a["id"], "Alpha study says spacing helps.", page=1, actor="agent")["id"]
        knowledge.create_item(self.ws, kind="cited", statement="Kernels help", source_id=a["id"], quote_ids=[qid], about_work_id=work["id"], actor="agent")
        self.assertEqual(self._works(), [("Kernel attention for user interface parsing", 1)])
        new = self._paper("Kernel attention for user interface parsing", [], authors=["Soo Kim"], year=2023)
        self.assertEqual(self.ws.db.conn.execute("SELECT matched_source_id FROM works").fetchone()[0], new["id"])
        self.assertEqual(self._works(), [])

    def test_empty_title_source_and_rejected_or_retracted_cited_claims(self) -> None:
        a = self._paper("Alpha study", ["doi: 10.1000/only-doi"])
        self._paper("---", [])
        # Empty-title source must not shadow a DOI-only cited reference
        self.assertEqual([w["doi"] for w in reading.reading_list(self.ws)["works"]], ["10.1000/only-doi"])

        # Works backed only by rejected or retracted cited items are excluded from reading_list
        w_rej = sources.add_work(self.ws, reference_text="Rej 2022", title="Rejected cited work title", authors=["A"], year=2022, actor="agent")
        w_ret = sources.add_work(self.ws, reference_text="Ret 2021", title="Retracted cited work title", authors=["B"], year=2021, actor="agent")
        qid = knowledge.add_quote(self.ws, a["id"], "Alpha study says spacing helps.", page=1, actor="agent")["id"]
        it_rej = knowledge.create_item(self.ws, kind="cited", statement="Rejected claim.", source_id=a["id"], quote_ids=[qid], about_work_id=w_rej["id"], actor="agent")
        it_ret = knowledge.create_item(self.ws, kind="cited", statement="Retracted claim.", source_id=a["id"], quote_ids=[qid], about_work_id=w_ret["id"], actor="human")
        knowledge.check_item(self.ws, it_rej["id"], "reject", note="bad", actor="human")
        knowledge.retract_item(self.ws, it_ret["id"], reason="wrong", actor="human")
        titles = [w["title"] for w in reading.reading_list(self.ws)["works"]]
        self.assertNotIn("Rejected cited work title", titles)
        self.assertNotIn("Retracted cited work title", titles)

    def test_untitled_paper_does_not_drop_doi_only_cited_works(self) -> None:
        # Library contains an untitled paper whose _title_key("") is empty
        untitled = self._paper("Temp Title", [])
        with self.ws.db.transaction(actor="human") as tx:
            tx.update_row("sources", {"id": untitled["id"]}, {"title": ""})
        # Another paper cites a DOI-only work (no parsed title)
        self._paper("Citing Study", ["1. Doe J. N Engl J Med. 2021;384:1-2. doi:10.1056/NEJMoa2100001."])
        dois = [w["doi"] for w in reading.reading_list(self.ws)["works"]]
        self.assertIn("10.1056/NEJMoa2100001", dois)


if __name__ == "__main__":
    unittest.main()

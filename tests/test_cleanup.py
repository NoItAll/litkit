"""cleanup.py: the extracted page markdown cleaned without changing a word or number; and extract.py using it."""
import argparse, json, os, re, shutil, tempfile, unittest
from pathlib import Path
from unittest import mock

from litkit import cleanup, grounding
from tests._pdf_helpers import make_pdf


def digits(text):
    return re.findall(r"\d+", text)


class Characters(unittest.TestCase):
    def test_ligatures_spaces_invisible(self):
        self.assertEqual(cleanup.chars("the ﬁnal eﬃciency ﬂow, ﬀ, ﬄ"), "the final efficiency flow, ff, ffl")
        self.assertEqual(cleanup.chars("evalu­ation of the  data​ set   now  "), "evaluation of the data set now")
        self.assertEqual(cleanup.chars("12 000 and 5 %"), "12 000 and 5 %")
        self.assertEqual(cleanup.chars("x² and H₂O, ½"), "x² and H₂O, ½")   # no NFKC: numbers stay as printed

    def test_indentation_and_code_fences_kept(self):
        text = "    - a  list\n```\nx  =  1   \n```\nend  "
        self.assertEqual(cleanup.chars(text), "    - a list\n```\nx  =  1   \n```\nend")


class RunningHeaders(unittest.TestCase):
    COUNTS = (17, 4, 93, 8, 51, 26)

    def doc(self, n=6):
        return [f"Journal of Widgets 12 (2026) {100 + i}\n\n# {i + 1} Part\n\nWe saw {self.COUNTS[i]} widgets in 2 rooms.\n\n"
                f"Preprint, do not cite\n\n{i + 1}" for i in range(n)]

    def test_dropped_on_most_pages_page_one_keeps_its_header(self):
        out = cleanup.running(self.doc())
        self.assertTrue(out[0].startswith("Journal of Widgets 12 (2026) 100"))   # naming reads page 1
        self.assertTrue(out[0].endswith("Preprint, do not cite"))   # page 1 loses only its page number
        for i, page in enumerate(out[1:], 2):
            self.assertEqual(page, f"# {i} Part\n\nWe saw {self.COUNTS[i - 1]} widgets in 2 rooms.")

    def test_kept_when_rare_or_in_the_body_or_a_heading(self):
        words = ("cats", "dogs", "owls", "bats", "rats")
        pages = [f"# Results\n\nabout {w}\n\nmore {w}\n\nshared line\n\nlast {w}\n\nend {w}\n\n({n})"
                 for w, n in zip(words, (3, 1, 7, 4, 9))]
        self.assertEqual(cleanup.running(pages), pages)   # mid-page; a heading; equation numbers
        counts = [f"{n} widgets seen\n\nbody {w}" for w, n in zip(words, (12, 40, 7, 99, 3))]
        self.assertEqual(cleanup.running(counts), counts)   # numbers that do not follow the page
        two = ["Copyright line\n\ntext a", "Copyright line\n\ntext b", "text c", "text d", "text e", "text f"]
        self.assertEqual(cleanup.running(two), two)   # on 1 of 5 later pages only
        caps = [f"Figure 1: the same caption\n\nbody words about {w}" for w in words]
        self.assertEqual(cleanup.running(caps), caps)
        tables = [f"| a | b |\n|---|---|\n| 1 | 2 |\n\nbody {w}" for w in words]
        self.assertEqual(cleanup.running(tables), tables)
        long = [f"{'many words ' * 10}\n\nbody {w}" for w in words]
        self.assertEqual(cleanup.running(long), long)

    def test_page_number_styles(self):
        for fmt in ("{}", "- {} -", "Page {}", "Page {} of 9", "{} / 9"):
            words = ("cats", "dogs", "owls", "bats", "rats")
            pages = [f"text about {w}\n\n{fmt.format(i + 3)}" for i, w in enumerate(words)]
            self.assertEqual(cleanup.running(pages), [f"text about {w}" for w in words], fmt)
        mid = [f"text about {w}\n\n{i + 3}\n\nmore on {w}" for i, w in enumerate(words)]
        self.assertEqual(cleanup.running(mid), mid)   # a bare number mid-page is no page number


class Hyphens(unittest.TestCase):
    def check(self, printed, extracted, want):
        out = cleanup.pages([extracted], [printed])[0]
        self.assertEqual(out, want)
        self.assertEqual(digits(out), digits(printed), "numbers as printed")

    def test_compounds_come_back(self):
        self.check("on pages 10-\n20 a rise of 12-\n15 percent", "on pages 1020 a rise of 1215 percent",
                   "on pages 10-20 a rise of 12-15 percent")
        self.check("in COVID-\n19 data with GPT-\nbased prompts", "in COVID19 data with GPTbased prompts",
                   "in COVID-19 data with GPT-based prompts")
        self.check("an x-\nray and T-\ncell", "an x- ray and T- cell", "an x-ray and T-cell")
        self.check("a state-of-the-\nart end-\nto-end model", "a state-of-theart endto-end model",
                   "a state-of-the-art end-to-end model")
        self.check("a pan-\nEuropean and Navier-Stokes-\nBased run", "a panEuropean and Navier-StokesBased run",
                   "a pan-European and Navier-Stokes-Based run")

    def test_camel_case_names_are_not_split(self):
        """A capitalised part after a capitalised one may be one name (GitHub) or two (Monte-Carlo, Navier-Stokes):
        the paper's own spelling elsewhere decides; without it the printed hyphen stays."""
        self.check("on Git-\nHub; GitHub and JavaScript, Java-\nScript", "on GitHub; GitHub and JavaScript, JavaScript",
                   "on GitHub; GitHub and JavaScript, JavaScript")
        self.check("on Git-\nHub", "on Git- Hub", "on Git-Hub")   # the extractor left the hyphen and a space
        self.check("the Monte-\nCarlo run", "the MonteCarlo run", "the Monte-Carlo run")
        self.check("the Navier-\nStokes equations", "the NavierStokes equations", "the Navier-Stokes equations")
        self.check("an OpenStreet-\nMap layer", "an OpenStreetMap layer", "an OpenStreet-Map layer")
        self.check("RoBERTa-\nLarge and PubMed-\nCentral", "RoBERTaLarge and PubMedCentral", "RoBERTa-Large and PubMed-Central")
        self.check("the Monte-\nCarlo run; Monte-Carlo again", "the MonteCarlo run; Monte-Carlo again",
                   "the Monte-Carlo run; Monte-Carlo again")
        self.check("pages 10-\n20 of Git-\nHub", "pages 1020 of GitHub", "pages 10-20 of Git-Hub")

    def test_split_words_stay_joined(self):
        self.check("The evalu-\nation is self-super-\nvised", "The evaluation is self-supervised", "The evaluation is self-supervised")
        self.check("The evalu-\nation", "The evalu-\nation", "The evaluation")   # left in the markdown: joined

    def test_the_paper_decides(self):
        self.check("a data-\ndriven method; data-driven again", "a datadriven method; data-driven again",
                   "a data-driven method; data-driven again")
        self.check("pre-\nprocessing first; preprocessing then", "preprocessing first; preprocessing then",
                   "preprocessing first; preprocessing then")   # printed joined elsewhere: never changed
        self.check("a data-\ndriven method", "a datadriven method", "a datadriven method")   # unclear: as extracted
        self.check("pre-\n and post-processing; the pre- and", "pre- and post-processing; the pre- and",
                   "pre- and post-processing; the pre- and")   # "pre- and" is printed: its space stays

    def test_only_whole_words(self):
        self.check("GPT-\nbased, and GPTbased2", "GPTbased, and GPTbased2", "GPT-based, and GPTbased2")

    def test_s1_1_linear_break_and_huge_digit_run(self):
        import time

        long_run = "a" * 100_000
        t0 = time.monotonic()
        out = cleanup.pages([long_run])
        self.assertLess(time.monotonic() - t0, 1.5)
        self.assertEqual(out, [long_run])

        huge_num = "9" * 5000
        out2 = cleanup.pages([f"{huge_num}\n\nBody paragraph."])
        self.assertEqual(out2, [f"{huge_num}\n\nBody paragraph."])


class ExtractCleans(unittest.TestCase):
    """A 4-page PDF with a running header, page numbers, line-end hyphens and a ligature, through extract_pdf."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="litkit-cleanup-"))
        lines = [
            "The evalu-",
            "ation of the data-",
            "driven method with COVID-",
            "19 cases rose by 12.5",
            "percent on pages 10-",
        ]
        pages = []
        for n in range(1, 5):
            items = [
                (72, 40, "Journal of Widget Research 12 (2026)", 8, False),
                (300, 800, str(100 + n), 8, False),
                (72, 80, f"{n} Section", 13, False),
            ]
            for i, line in enumerate([*lines, f"20 of part {n}; we use data-driven widgets."]):
                items.append((72, 110 + i * 14, line, 10, False))
            pages.append({"items": items})
        make_pdf(cls.tmp / "widgets.pdf", pages, width=595, height=842)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, True)

    def test_raw_md(self):
        from litkit.services import Workspace, ingest
        v = Path(tempfile.mkdtemp(prefix="v-", dir=self.tmp))
        ws = Workspace(v)
        try:
            r = ingest.ingest_pdf(ws, self.tmp / "widgets.pdf", title="Widgets", actor="human")
            raw = (ws.papers_dir / r["id"] / "raw.md").read_text(encoding="utf-8")
            self.assertIn("Journal of Widget Research", raw)
            self.assertEqual(r["extractor"], "pypdfium2")
        finally:
            ws.close()


if __name__ == "__main__":
    unittest.main()

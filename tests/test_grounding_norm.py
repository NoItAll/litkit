"""Grounding: Unicode hyphens and quotation marks match, numbers match across separators ("1,204" = "1204", "5,9" =
"5.9", "1.204" ≠ "1,204", ".45" = "0.45"), a claim's sign must match, labels are no numbers in a claim, a source's
glued numbers count, a match never starts or ends inside a hyphenated word."""
import unittest

from litkit import cleanup
from litkit.grounding import find, fold, norm, support

ACCEPT = [("1204", "1,204"), ("1,204", "1204"), ("1.204", "1.204"), ("5.9", "5,9"), ("5,9", "5.9"), ("37.5", "37,5"),
          ("1,204.5", "1204.5"), ("1,204,567", "1204567"), ("74.8", "74.8"), ("1,2045", "1.2045"),
          ("0.001", "0,001"), ("0,001", "0.001"), ("10,001", "10001"), (".45", "0.45"), ("0.45", ".45"),
          ("p < .001", "p < 0.001"), ("p < 0.001", "p<.001"), ("0.3", "-0.3"), ("12.5", "−12.5"), ("-12.5", "−12.5"),
          ("−0.3", "-0.3"), ("-.45", "-0.45"), ("5-10", "5 to 10"), ("10", "COVID-10"), ("10", "5-10"),
          ("(-0.3)", "-0.3"), ("β = -0.21", "β = − 0.21"), ("(-3)", "( - 3)")]
REJECT = [("60.0", "60"), ("60", "60.0"), ("12.04", "1,204"), ("1,2", "12"), ("12", "1,2"), ("1204", "120"),
          ("4.8", "74.8"), ("1,204", "1,2045"), ("5.9", "59"), ("0.05", "5"), ("1,204", "1.204"), ("1.204", "1,204"),
          ("1204", "1.204"), ("10,045", "10.045"), ("1,204.5", "1.204,5"), ("10,001", "10.001"), ("0,001", "1"),
          (".45", "45"), ("45", ".45"), (".45", "0.25"), ("-12.5", "12.5"), ("−12.5", "12.5"), ("-0.3", "0.3"),
          ("-10", "5-10"), ("-19", "COVID-19"), ("-.45", "0.45"), ("0.45", "-.25")]


class Numbers(unittest.TestCase):
    def test_pairs(self):
        for stmt, src in ACCEPT:
            self.assertEqual(support(f"Value {stmt} found", [f"The value {src} was found"]), [], (stmt, src))
        for stmt, src in REJECT:
            self.assertTrue(support(f"Value {stmt} found", [f"The value {src} was found"]), (stmt, src))

    def test_percent_and_german(self):
        self.assertEqual(support("Nurses slept 5.9 hours (n = 1204); 37.5% were tired.",
                                 ["Nurses schliefen 5,9 Stunden (n = 1204); 37,5 % waren müde."]), [])
        self.assertTrue(support("The trial enrolled 1,204 patients.", ["The odds ratio was 1.204 (95% CI) for patients enrolled."]))

    def test_a_sources_glued_numbers_count(self):   # extraction glues words to numbers; a claim's label stays no number
        self.assertEqual(support("Mortality fell to 12 percent.", ["Mortality fell to12% among patients."]), [])
        self.assertTrue(support("Mortality fell to 13 percent.", ["Mortality fell to12% among patients."]))
        self.assertEqual(support("Mortality fell to12% among patients.", ["Mortality fell to 12 percent."]), [])
        self.assertEqual(support("Table3 shows mortality fell to 12 percent.", ["Mortality fell to 12 percent."]), [])

    def test_invisible_and_modifier_letters_hide_nothing(self):
        src = ["Accuracy was 74.8 percent."]
        for ch in "\u3164\u115f\uffa0\u02bc\u02bb\u00aa\u00ba\u207f\u00b7\u200d\u034f\u2060":
            self.assertTrue(support(f"Accuracy reaches {ch}95.1 percent", src), hex(ord(ch)))
        for ok in ("P1", "H2", "Table3", "Tabelle3", "Ärzte2", "Ж4", "β2"):
            self.assertEqual(support(f"{ok} reaches 74.8 percent accuracy", src), [], ok)

    def test_labels_are_not_numbers_but_standalone_numbers_are(self):
        src = ["Ich schlafe oft nur vier Stunden."]
        self.assertEqual(support("P1 schläft oft nur vier Stunden.", src), [])
        self.assertEqual(support("P12 und H2 schlafen nur vier Stunden.", src), [])
        self.assertEqual(support("P1,5 schläft oft nur vier Stunden.", src), [])
        for bad in ("n=120", "p<0.05", "3 times", "74.8%", "Study 3"):
            self.assertTrue(support(f"P1 schläft vier Stunden, {bad}.", src), bad)


T_IDS = ['es ist „anstrengend“, «ja» ‐ x‑y', "plain ASCII “quotes” — self-reported"]
BLOCKS = ("<!-- page 1 -->\n\nDie Pflegekräfte sagten „es ist anstrengend“ und schliefen kaum.\n\n"
          "We measured self‐reported sleep in a large‐scale cohort.\n\nPlain ASCII with “quotes” and self-reported data.\n")


class Ids(unittest.TestCase):
    """norm() keeps deterministic NFKC normalization while fold() folds quotes/hyphens for matching."""

    def test_norm_and_fold_match(self):
        self.assertEqual(norm(T_IDS[0]), "es ist „anstrengend\", «ja» ‐ x‐y")  # NFKC only: U+2011 -> U+2010
        self.assertGreaterEqual(find(fold(BLOCKS), fold('Pflegekräfte sagten "es ist anstrengend" und')), 0)


HAY = fold("The treatment effect was non-significant for all three outcome groups (r = -0.2, 5-10 days).")
FIND_ACCEPT = ["the treatment effect was non-significant", "was non-significant for all three", "10 days",
               "outcome groups (r = -0.2", "for all three outcome groups"]
FIND_REJECT = ["significant for all three outcome groups", "the treatment effect was non", "0.2, 5-10 days"]


class Hyphens(unittest.TestCase):
    def test_find_never_cuts_a_hyphenated_word(self):
        for q in FIND_ACCEPT:
            self.assertGreaterEqual(find(HAY, fold(q)), 0, q)
        for q in FIND_REJECT:
            self.assertEqual(find(HAY, fold(q)), -1, q)
        self.assertEqual(find(fold("a self‐reported, large‑scale cohort"), fold("reported, large")), -1)
        em = fold("in every cohort we studied—but only for six weeks—anxiety fell")   # an em-dash is no hyphen
        for q in ("in every cohort we studied", "but only for six weeks", "studied — but only", "studied—but only"):
            self.assertGreaterEqual(find(em, fold(q)), 0, q)
        self.assertTrue(support('It was "significant for all three outcome groups".', [HAY]))


class Characters(unittest.TestCase):
    def test_hyphens(self):
        for h in "‐‑‒⁃":
            self.assertEqual(fold(f"self{h}reported"), fold("self-reported"))
            self.assertEqual(fold(f"data{h}\ndriven"), "datadriven")
            self.assertEqual(find(fold(f"a self{h}reported and large{h}scale cohort"), fold("self-reported and large-scale")), 2)

    def test_quotation_marks(self):
        self.assertEqual(fold("es ist „anstrengend“, ‚so‘ « ja » ‹ x ›"), fold('es ist "anstrengend", \'so\' " ja " \' x \''))
        self.assertEqual(support('Er sagt „das ist ganz anders“ oft.', ['Er sagt "das ist ganz anders" oft.']), [])
        self.assertTrue(support('Er sagt «das ist ganz falsch» oft.', ['Er sagt "das ist ganz anders" oft.']))

    def test_cleanup_maps_unicode_hyphens(self):
        out = cleanup.pages(["We measured self‐reported and large‑scale data."], [""])
        self.assertIn("self-reported and large-scale", out[0])


if __name__ == "__main__":
    unittest.main()

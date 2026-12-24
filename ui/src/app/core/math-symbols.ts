/**
 * Curated offline mathematical symbol catalog (~190+ symbols & templates) + Mermaid starter templates.
 * Used by both MathSymbolPickerComponent and the CodeMirror `\` LaTeX autocomplete source.
 */

export type MathCategory =
  | 'greek'
  | 'operators'
  | 'relations'
  | 'logic'
  | 'arrows'
  | 'structures'
  | 'stats';

export interface MathSymbolEntry {
  tex: string;
  glyph: string;
  name: string;
  category: MathCategory;
  keywords: string;
  /** Optional cursor offset from end of inserted `tex` (negative moves left inside braces). */
  cursorOffset?: number;
}

export const MATH_CATEGORIES: ReadonlyArray<{ id: MathCategory; label: string }> = [
  { id: 'greek', label: 'Greek' },
  { id: 'operators', label: 'Operators & Calculus' },
  { id: 'relations', label: 'Relations' },
  { id: 'logic', label: 'Sets & Logic' },
  { id: 'arrows', label: 'Arrows' },
  { id: 'structures', label: 'Structures & Matrices' },
  { id: 'stats', label: 'Stats & Research' },
];

export const MATH_SYMBOLS: ReadonlyArray<MathSymbolEntry> = [
  // --- Greek ---
  { tex: '\\alpha', glyph: 'α', name: 'alpha', category: 'greek', keywords: 'greek lowercase significance level' },
  { tex: '\\beta', glyph: 'β', name: 'beta', category: 'greek', keywords: 'greek lowercase coefficient regression' },
  { tex: '\\gamma', glyph: 'γ', name: 'gamma', category: 'greek', keywords: 'greek lowercase discount' },
  { tex: '\\delta', glyph: 'δ', name: 'delta', category: 'greek', keywords: 'greek lowercase difference' },
  { tex: '\\epsilon', glyph: 'ϵ', name: 'epsilon', category: 'greek', keywords: 'greek lowercase error small' },
  { tex: '\\varepsilon', glyph: 'ε', name: 'varepsilon', category: 'greek', keywords: 'greek lowercase error residual' },
  { tex: '\\zeta', glyph: 'ζ', name: 'zeta', category: 'greek', keywords: 'greek lowercase' },
  { tex: '\\eta', glyph: 'η', name: 'eta', category: 'greek', keywords: 'greek lowercase learning rate effect size' },
  { tex: '\\theta', glyph: 'θ', name: 'theta', category: 'greek', keywords: 'greek lowercase angle parameter' },
  { tex: '\\vartheta', glyph: 'ϑ', name: 'vartheta', category: 'greek', keywords: 'greek lowercase parameter' },
  { tex: '\\iota', glyph: 'ι', name: 'iota', category: 'greek', keywords: 'greek lowercase' },
  { tex: '\\kappa', glyph: 'κ', name: 'kappa', category: 'greek', keywords: 'greek lowercase cohen inter-rater agreement' },
  { tex: '\\lambda', glyph: 'λ', name: 'lambda', category: 'greek', keywords: 'greek lowercase eigenvalue regularization rate' },
  { tex: '\\mu', glyph: 'μ', name: 'mu', category: 'greek', keywords: 'greek lowercase mean average' },
  { tex: '\\nu', glyph: 'ν', name: 'nu', category: 'greek', keywords: 'greek lowercase degrees of freedom frequency' },
  { tex: '\\xi', glyph: 'ξ', name: 'xi', category: 'greek', keywords: 'greek lowercase' },
  { tex: '\\pi', glyph: 'π', name: 'pi', category: 'greek', keywords: 'greek lowercase policy circle constant' },
  { tex: '\\rho', glyph: 'ρ', name: 'rho', category: 'greek', keywords: 'greek lowercase correlation spearman density' },
  { tex: '\\sigma', glyph: 'σ', name: 'sigma', category: 'greek', keywords: 'greek lowercase standard deviation sigmoid' },
  { tex: '\\tau', glyph: 'τ', name: 'tau', category: 'greek', keywords: 'greek lowercase kendall temperature time' },
  { tex: '\\upsilon', glyph: 'υ', name: 'upsilon', category: 'greek', keywords: 'greek lowercase' },
  { tex: '\\phi', glyph: 'ϕ', name: 'phi', category: 'greek', keywords: 'greek lowercase feature map' },
  { tex: '\\varphi', glyph: 'φ', name: 'varphi', category: 'greek', keywords: 'greek lowercase golden ratio' },
  { tex: '\\chi', glyph: 'χ', name: 'chi', category: 'greek', keywords: 'greek lowercase chi-squared' },
  { tex: '\\psi', glyph: 'ψ', name: 'psi', category: 'greek', keywords: 'greek lowercase wave' },
  { tex: '\\omega', glyph: 'ω', name: 'omega', category: 'greek', keywords: 'greek lowercase frequency' },
  { tex: '\\Gamma', glyph: 'Γ', name: 'Gamma', category: 'greek', keywords: 'greek uppercase function' },
  { tex: '\\Delta', glyph: 'Δ', name: 'Delta', category: 'greek', keywords: 'greek uppercase change difference laplacian' },
  { tex: '\\Theta', glyph: 'Θ', name: 'Theta', category: 'greek', keywords: 'greek uppercase big theta parameters' },
  { tex: '\\Lambda', glyph: 'Λ', name: 'Lambda', category: 'greek', keywords: 'greek uppercase diagonal matrix' },
  { tex: '\\Xi', glyph: 'Ξ', name: 'Xi', category: 'greek', keywords: 'greek uppercase' },
  { tex: '\\Pi', glyph: 'Π', name: 'Pi', category: 'greek', keywords: 'greek uppercase product' },
  { tex: '\\Sigma', glyph: 'Σ', name: 'Sigma', category: 'greek', keywords: 'greek uppercase sum covariance matrix' },
  { tex: '\\Phi', glyph: 'Φ', name: 'Phi', category: 'greek', keywords: 'greek uppercase normal cdf' },
  { tex: '\\Psi', glyph: 'Ψ', name: 'Psi', category: 'greek', keywords: 'greek uppercase' },
  { tex: '\\Omega', glyph: 'Ω', name: 'Omega', category: 'greek', keywords: 'greek uppercase sample space big omega' },

  // --- Operators & Calculus ---
  { tex: '\\sum_{i=1}^{n}', glyph: '∑', name: 'summation', category: 'operators', keywords: 'sum sigma total series' },
  { tex: '\\prod_{i=1}^{n}', glyph: '∏', name: 'product', category: 'operators', keywords: 'prod pi multiply series' },
  { tex: '\\int_{a}^{b}', glyph: '∫', name: 'integral', category: 'operators', keywords: 'calculus integrate definite' },
  { tex: '\\iint', glyph: '∬', name: 'double integral', category: 'operators', keywords: 'calculus surface integrate' },
  { tex: '\\oint', glyph: '∮', name: 'contour integral', category: 'operators', keywords: 'calculus closed path' },
  { tex: '\\lim_{x \\to \\infty}', glyph: 'lim', name: 'limit', category: 'operators', keywords: 'calculus approach infinity' },
  { tex: '\\partial', glyph: '∂', name: 'partial derivative', category: 'operators', keywords: 'calculus diff gradient' },
  { tex: '\\nabla', glyph: '∇', name: 'nabla / gradient', category: 'operators', keywords: 'grad del divergence curl vector' },
  { tex: '\\infty', glyph: '∞', name: 'infinity', category: 'operators', keywords: 'infinite unbounded' },
  { tex: '\\pm', glyph: '±', name: 'plus-minus', category: 'operators', keywords: 'plus minus confidence error' },
  { tex: '\\mp', glyph: '∓', name: 'minus-plus', category: 'operators', keywords: 'minus plus' },
  { tex: '\\times', glyph: '×', name: 'times / cross product', category: 'operators', keywords: 'multiply cartesian cross' },
  { tex: '\\cdot', glyph: '·', name: 'dot product', category: 'operators', keywords: 'multiply dot scalar inner' },
  { tex: '\\div', glyph: '÷', name: 'division', category: 'operators', keywords: 'divide' },
  { tex: '\\circ', glyph: '∘', name: 'composition', category: 'operators', keywords: 'compose function circle' },
  { tex: '\\odot', glyph: '⊙', name: 'Hadamard product', category: 'operators', keywords: 'elementwise multiply circle dot' },
  { tex: '\\otimes', glyph: '⊗', name: 'tensor product', category: 'operators', keywords: 'kronecker outer product' },
  { tex: '\\oplus', glyph: '⊕', name: 'direct sum / XOR', category: 'operators', keywords: 'plus circle xor' },
  { tex: '\\star', glyph: '⋆', name: 'star / convolution', category: 'operators', keywords: 'asterisk convolve' },
  { tex: '\\dagger', glyph: '†', name: 'dagger / pseudoinverse', category: 'operators', keywords: 'adjoint conjugate transpose' },
  { tex: '\\log', glyph: 'log', name: 'logarithm', category: 'operators', keywords: 'log natural base' },
  { tex: '\\ln', glyph: 'ln', name: 'natural log', category: 'operators', keywords: 'logarithm euler' },
  { tex: '\\exp', glyph: 'exp', name: 'exponential', category: 'operators', keywords: 'e power' },
  { tex: '\\sin', glyph: 'sin', name: 'sine', category: 'operators', keywords: 'trig' },
  { tex: '\\cos', glyph: 'cos', name: 'cosine', category: 'operators', keywords: 'trig similarity' },
  { tex: '\\max', glyph: 'max', name: 'maximum', category: 'operators', keywords: 'optimize largest' },
  { tex: '\\min', glyph: 'min', name: 'minimum', category: 'operators', keywords: 'optimize smallest' },
  { tex: '\\sup', glyph: 'sup', name: 'supremum', category: 'operators', keywords: 'least upper bound' },
  { tex: '\\inf', glyph: 'inf', name: 'infimum', category: 'operators', keywords: 'greatest lower bound' },
  { tex: '\\cdots', glyph: '⋯', name: 'centered dots', category: 'operators', keywords: 'ellipsis horizontal' },
  { tex: '\\ldots', glyph: '…', name: 'baseline dots', category: 'operators', keywords: 'ellipsis sequence' },
  { tex: '\\vdots', glyph: '⋮', name: 'vertical dots', category: 'operators', keywords: 'ellipsis matrix' },
  { tex: '\\ddots', glyph: '⋱', name: 'diagonal dots', category: 'operators', keywords: 'ellipsis matrix' },

  // --- Relations ---
  { tex: '\\le', glyph: '≤', name: 'less than or equal', category: 'relations', keywords: 'leq inequality' },
  { tex: '\\ge', glyph: '≥', name: 'greater than or equal', category: 'relations', keywords: 'geq inequality' },
  { tex: '\\neq', glyph: '≠', name: 'not equal', category: 'relations', keywords: 'different inequality' },
  { tex: '\\approx', glyph: '≈', name: 'approximately equal', category: 'relations', keywords: 'about roughly near' },
  { tex: '\\equiv', glyph: '≡', name: 'equivalent / congruent', category: 'relations', keywords: 'identical modulo define' },
  { tex: '\\sim', glyph: '∼', name: 'distributed as / similar', category: 'relations', keywords: 'tilde sample distribution' },
  { tex: '\\simeq', glyph: '≃', name: 'asymptotically equal', category: 'relations', keywords: 'similar equal isomorphic' },
  { tex: '\\cong', glyph: '≅', name: 'congruent / isomorphic', category: 'relations', keywords: 'geometry algebra' },
  { tex: '\\propto', glyph: '∝', name: 'proportional to', category: 'relations', keywords: 'scales bayes' },
  { tex: '\\ll', glyph: '≪', name: 'much less than', category: 'relations', keywords: 'small order' },
  { tex: '\\gg', glyph: '≫', name: 'much greater than', category: 'relations', keywords: 'large order' },
  { tex: '\\perp', glyph: '⊥', name: 'perpendicular / independent', category: 'relations', keywords: 'orthogonal independence' },
  { tex: '\\parallel', glyph: '∥', name: 'parallel', category: 'relations', keywords: 'norm kl divergence' },
  { tex: '\\triangleq', glyph: '≜', name: 'defined as', category: 'relations', keywords: 'definition equal triangle' },
  { tex: ':=', glyph: ':=', name: 'colon equals (definition)', category: 'relations', keywords: 'assign define' },
  { tex: '\\mid', glyph: '∣', name: 'given / divides', category: 'relations', keywords: 'conditional probability bar' },

  // --- Sets & Logic ---
  { tex: '\\in', glyph: '∈', name: 'element of', category: 'logic', keywords: 'member belongs set' },
  { tex: '\\notin', glyph: '∉', name: 'not element of', category: 'logic', keywords: 'not member set' },
  { tex: '\\subset', glyph: '⊂', name: 'proper subset', category: 'logic', keywords: 'set contained' },
  { tex: '\\subseteq', glyph: '⊆', name: 'subset or equal', category: 'logic', keywords: 'set contained' },
  { tex: '\\supset', glyph: '⊃', name: 'superset', category: 'logic', keywords: 'set contains' },
  { tex: '\\cup', glyph: '∪', name: 'union', category: 'logic', keywords: 'set or combine' },
  { tex: '\\cap', glyph: '∩', name: 'intersection', category: 'logic', keywords: 'set and overlap' },
  { tex: '\\setminus', glyph: '∖', name: 'set difference', category: 'logic', keywords: 'minus without' },
  { tex: '\\emptyset', glyph: '∅', name: 'empty set', category: 'logic', keywords: 'null nothing zero' },
  { tex: '\\forall', glyph: '∀', name: 'for all', category: 'logic', keywords: 'universal quantifier every' },
  { tex: '\\exists', glyph: '∃', name: 'there exists', category: 'logic', keywords: 'existential quantifier some' },
  { tex: '\\nexists', glyph: '∄', name: 'does not exist', category: 'logic', keywords: 'no none' },
  { tex: '\\neg', glyph: '¬', name: 'logical not', category: 'logic', keywords: 'negation' },
  { tex: '\\land', glyph: '∧', name: 'logical and', category: 'logic', keywords: 'conjunction wedge' },
  { tex: '\\lor', glyph: '∨', name: 'logical or', category: 'logic', keywords: 'disjunction vee' },
  { tex: '\\implies', glyph: '⟹', name: 'implies', category: 'logic', keywords: 'therefore entails arrow' },
  { tex: '\\iff', glyph: '⟺', name: 'if and only if', category: 'logic', keywords: 'equivalent biconditional' },
  { tex: '\\therefore', glyph: '∴', name: 'therefore', category: 'logic', keywords: 'conclusion proof' },
  { tex: '\\because', glyph: '∵', name: 'because', category: 'logic', keywords: 'since proof' },
  { tex: '\\mathbb{R}', glyph: 'ℝ', name: 'real numbers', category: 'logic', keywords: 'reals space field' },
  { tex: '\\mathbb{N}', glyph: 'ℕ', name: 'natural numbers', category: 'logic', keywords: 'naturals integers' },
  { tex: '\\mathbb{Z}', glyph: 'ℤ', name: 'integers', category: 'logic', keywords: 'whole numbers' },
  { tex: '\\mathbb{Q}', glyph: 'ℚ', name: 'rational numbers', category: 'logic', keywords: 'rationals' },
  { tex: '\\mathbb{C}', glyph: 'ℂ', name: 'complex numbers', category: 'logic', keywords: 'complex plane' },
  { tex: '\\mathbb{E}', glyph: '𝔼', name: 'expectation operator', category: 'logic', keywords: 'expected value mean' },
  { tex: '\\mathbb{P}', glyph: 'ℙ', name: 'probability measure', category: 'logic', keywords: 'prob chance' },
  { tex: '\\mathcal{O}', glyph: '𝒪', name: 'big-O complexity', category: 'logic', keywords: 'asymptotic runtime' },

  // --- Arrows ---
  { tex: '\\to', glyph: '→', name: 'right arrow', category: 'arrows', keywords: 'rightarrow maps approaches' },
  { tex: '\\leftarrow', glyph: '←', name: 'left arrow', category: 'arrows', keywords: 'assign from' },
  { tex: '\\leftrightarrow', glyph: '↔', name: 'bidirectional arrow', category: 'arrows', keywords: 'both' },
  { tex: '\\Rightarrow', glyph: '⇒', name: 'double right arrow', category: 'arrows', keywords: 'implies' },
  { tex: '\\Leftarrow', glyph: '⇐', name: 'double left arrow', category: 'arrows', keywords: 'implied by' },
  { tex: '\\Leftrightarrow', glyph: '⇔', name: 'double bidirectional', category: 'arrows', keywords: 'iff' },
  { tex: '\\mapsto', glyph: '↦', name: 'maps to', category: 'arrows', keywords: 'function definition' },
  { tex: '\\hookrightarrow', glyph: '↪', name: 'inclusion / embedding', category: 'arrows', keywords: 'injective hook' },
  { tex: '\\uparrow', glyph: '↑', name: 'up arrow', category: 'arrows', keywords: 'increase higher' },
  { tex: '\\downarrow', glyph: '↓', name: 'down arrow', category: 'arrows', keywords: 'decrease lower' },

  // --- Structures & Matrices ---
  { tex: '\\frac{a}{b}', glyph: 'a/b', name: 'fraction', category: 'structures', keywords: 'divide ratio numerator denominator', cursorOffset: -4 },
  { tex: '\\sqrt{x}', glyph: '√x', name: 'square root', category: 'structures', keywords: 'radical root', cursorOffset: -1 },
  { tex: '\\sqrt[n]{x}', glyph: 'ⁿ√x', name: 'nth root', category: 'structures', keywords: 'radical root', cursorOffset: -1 },
  { tex: 'x^{n}', glyph: 'xⁿ', name: 'superscript / power', category: 'structures', keywords: 'exponent power', cursorOffset: -1 },
  { tex: 'x_{i}', glyph: 'xᵢ', name: 'subscript / index', category: 'structures', keywords: 'index sub', cursorOffset: -1 },
  { tex: '\\binom{n}{k}', glyph: '(n k)', name: 'binomial coefficient', category: 'structures', keywords: 'choose combinations', cursorOffset: -4 },
  { tex: '\\hat{x}', glyph: 'x̂', name: 'hat (estimator)', category: 'structures', keywords: 'estimate predicted accent', cursorOffset: -1 },
  { tex: '\\bar{x}', glyph: 'x̄', name: 'bar (sample mean)', category: 'structures', keywords: 'mean average accent', cursorOffset: -1 },
  { tex: '\\tilde{x}', glyph: 'x̃', name: 'tilde', category: 'structures', keywords: 'approx accent', cursorOffset: -1 },
  { tex: '\\vec{x}', glyph: 'x⃗', name: 'vector arrow', category: 'structures', keywords: 'vector bold', cursorOffset: -1 },
  { tex: '\\mathbf{x}', glyph: '𝐱', name: 'bold math (vector/matrix)', category: 'structures', keywords: 'vector matrix bold', cursorOffset: -1 },
  { tex: '\\dot{x}', glyph: 'ẋ', name: 'time derivative dot', category: 'structures', keywords: 'velocity derivative', cursorOffset: -1 },
  { tex: '\\overline{x}', glyph: 'x̅', name: 'overline / complement', category: 'structures', keywords: 'conjugate closure', cursorOffset: -1 },
  { tex: '\\|x\\|_2', glyph: '‖x‖₂', name: 'L2 norm', category: 'structures', keywords: 'euclidean norm length' },
  { tex: '\\left( x \\right)', glyph: '(x)', name: 'auto-sized parentheses', category: 'structures', keywords: 'brackets grouping', cursorOffset: -8 },
  { tex: '\\text{label}', glyph: 'text', name: 'upright text in math', category: 'structures', keywords: 'words label', cursorOffset: -1 },
  {
    tex: '\\begin{pmatrix}\n  a & b \\\\\n  c & d\n\\end{pmatrix}',
    glyph: '[⋯]',
    name: 'parenthesized matrix',
    category: 'structures',
    keywords: 'matrix pmatrix linear algebra',
  },
  {
    tex: '\\begin{bmatrix}\n  a & b \\\\\n  c & d\n\\end{bmatrix}',
    glyph: '⟦⋯⟧',
    name: 'bracketed matrix',
    category: 'structures',
    keywords: 'matrix bmatrix linear algebra',
  },
  {
    tex: '\\begin{cases}\n  a & \\text{if } x > 0 \\\\\n  b & \\text{otherwise}\n\\end{cases}',
    glyph: '{⋯',
    name: 'piecewise cases',
    category: 'structures',
    keywords: 'piecewise function conditional cases',
  },
  {
    tex: '\\begin{aligned}\n  y &= a x + b \\\\\n    &= c\n\\end{aligned}',
    glyph: '≡',
    name: 'aligned equations',
    category: 'structures',
    keywords: 'multiline derivation align steps',
  },

  // --- Stats & Research ---
  { tex: '\\mathcal{N}(\\mu, \\sigma^2)', glyph: '𝒩(μ,σ²)', name: 'Normal distribution', category: 'stats', keywords: 'gaussian bell curve normal' },
  { tex: '\\mathbb{E}[X]', glyph: '𝔼[X]', name: 'Expected value', category: 'stats', keywords: 'expectation mean' },
  { tex: '\\operatorname{Var}(X)', glyph: 'Var(X)', name: 'Variance', category: 'stats', keywords: 'spread dispersion' },
  { tex: '\\operatorname{Cov}(X, Y)', glyph: 'Cov', name: 'Covariance', category: 'stats', keywords: 'joint variance' },
  { tex: '\\arg\\min_{\\theta}', glyph: 'argmin', name: 'arg min', category: 'stats', keywords: 'optimization loss minimize' },
  { tex: '\\arg\\max_{\\theta}', glyph: 'argmax', name: 'arg max', category: 'stats', keywords: 'optimization likelihood maximize' },
  { tex: 'P(A \\mid B)', glyph: 'P(A|B)', name: 'Conditional probability', category: 'stats', keywords: 'bayes given' },
  { tex: 'D_{\\mathrm{KL}}(P \\parallel Q)', glyph: 'KL(P‖Q)', name: 'KL divergence', category: 'stats', keywords: 'kullback leibler entropy information' },
  { tex: '\\widehat{\\beta}', glyph: 'β̂', name: 'Estimated beta', category: 'stats', keywords: 'regression estimator' },
  { tex: '\\chi^2', glyph: 'χ²', name: 'Chi-squared', category: 'stats', keywords: 'chi square test goodness fit' },
  { tex: 'p < 0.05', glyph: 'p<.05', name: 'p-value threshold', category: 'stats', keywords: 'significance hypothesis test' },
  { tex: 'R^2', glyph: 'R²', name: 'R-squared', category: 'stats', keywords: 'coefficient determination fit' },
  { tex: '\\mathrm{CI}_{95\\%}', glyph: 'CI₉₅', name: '95% confidence interval', category: 'stats', keywords: 'confidence interval error' },
  { tex: 'H_0', glyph: 'H₀', name: 'Null hypothesis', category: 'stats', keywords: 'hypothesis test null' },
  { tex: 'H_1', glyph: 'H₁', name: 'Alternative hypothesis', category: 'stats', keywords: 'hypothesis test alt' },
  { tex: '\\overset{\\text{i.i.d.}}{\\sim}', glyph: '∼ⁱⁱᵈ', name: 'i.i.d. distributed', category: 'stats', keywords: 'independent identically distributed sample' },
];

export function filterMathSymbols(query: string, category?: MathCategory | 'all'): MathSymbolEntry[] {
  const q = (query ?? '').trim().toLowerCase();
  const base = !category || category === 'all' ? MATH_SYMBOLS : MATH_SYMBOLS.filter((s) => s.category === category);
  if (!q) return [...base];
  const tokens = q.split(/\s+/).filter(Boolean);
  return base.filter((s) => {
    const hay = `${s.name} ${s.tex} ${s.glyph} ${s.keywords}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
}

export interface MermaidTemplate {
  id: string;
  label: string;
  description: string;
  code: string;
}

export const MERMAID_TEMPLATES: ReadonlyArray<MermaidTemplate> = [
  {
    id: 'flowchart',
    label: 'Flowchart',
    description: 'Process or argument flow',
    code: 'flowchart TD\n  A[Research Question] --> B[Literature Search]\n  B --> C{Relevant?}\n  C -->|Yes| D[Extract Findings]\n  C -->|No| E[Exclude]',
  },
  {
    id: 'sequence',
    label: 'Sequence Diagram',
    description: 'Step-by-step interaction',
    code: 'sequenceDiagram\n  participant U as Researcher\n  participant S as Corpus\n  participant M as Model\n  U->>S: Query passages\n  S-->>U: Verbatim quotes\n  U->>M: Synthesize claim',
  },
  {
    id: 'state',
    label: 'State Diagram',
    description: 'States and transitions',
    code: 'stateDiagram-v2\n  [*] --> Draft\n  Draft --> Checked: Verify quotes\n  Checked --> Revised: New evidence\n  Revised --> Checked',
  },
  {
    id: 'class',
    label: 'Concept / Class Diagram',
    description: 'Entities and relationships',
    code: 'classDiagram\n  class Paper {\n    +String title\n    +Int year\n  }\n  class Finding {\n    +String statement\n  }\n  Paper "1" --> "*" Finding : supports',
  },
  {
    id: 'er',
    label: 'Entity-Relationship',
    description: 'Relational data schema',
    code: 'erDiagram\n  STUDY ||--o{ PARTICIPANT : recruits\n  STUDY ||--|{ OUTCOME : measures',
  },
  {
    id: 'mindmap',
    label: 'Mindmap',
    description: 'Hierarchical concept map',
    code: 'mindmap\n  root((Central Theme))\n    Methods\n      Qualitative\n      Quantitative\n    Findings\n      Consensus\n      Open Gaps',
  },
];

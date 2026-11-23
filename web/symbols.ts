export interface MathSymbol { name: string; latex: string; preview?: string; keywords: string; category: string }

const structures: MathSymbol[] = [
  { name: 'fraction', latex: '\\frac{#0}{#?}', preview: '\\frac{a}{b}', keywords: 'divide division ratio quotient', category: 'Structures' },
  { name: 'power', latex: '{#0}^{#?}', preview: 'x^n', keywords: 'exponent superscript', category: 'Structures' },
  { name: 'subscript', latex: '{#0}_{#?}', preview: 'x_i', keywords: 'index lower', category: 'Structures' },
  { name: 'square root', latex: '\\sqrt{#0}', preview: '\\sqrt{x}', keywords: 'radical sqrt', category: 'Structures' },
  { name: 'nth root', latex: '\\sqrt[#?]{#0}', preview: '\\sqrt[n]{x}', keywords: 'radical cube', category: 'Structures' },
  { name: 'sum', latex: '\\sum_{#?}^{#?} #0', preview: '\\sum_{i=1}^{n} x_i', keywords: 'summation sigma series', category: 'Structures' },
  { name: 'product', latex: '\\prod_{#?}^{#?} #0', preview: '\\prod_{i=1}^{n} x_i', keywords: 'pi multiplication', category: 'Structures' },
  { name: 'integral', latex: '\\int_{#?}^{#?} #0\\,\\mathrm{d}#?', preview: '\\int_a^b f(x)\\,dx', keywords: 'calculus definite integration', category: 'Structures' },
  { name: 'limit', latex: '\\lim_{#?\\to #?} #0', preview: '\\lim_{x\\to a} f(x)', keywords: 'approaches calculus convergence', category: 'Structures' },
  { name: 'derivative', latex: '\\frac{\\mathrm{d}#0}{\\mathrm{d}#?}', preview: '\\frac{df}{dx}', keywords: 'differentiate differentiation calculus', category: 'Structures' },
  { name: 'partial derivative', latex: '\\frac{\\partial #0}{\\partial #?}', preview: '\\frac{\\partial f}{\\partial x}', keywords: 'differentiate calculus multivariable', category: 'Structures' },
  { name: 'matrix', latex: '\\begin{pmatrix}#? & #? \\\\ #? & #?\\end{pmatrix}', preview: '\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}', keywords: 'array linear algebra rows columns', category: 'Structures' },
  { name: 'bracket matrix', latex: '\\begin{bmatrix}#? & #? \\\\ #? & #?\\end{bmatrix}', preview: '\\begin{bmatrix}a&b\\\\c&d\\end{bmatrix}', keywords: 'array linear algebra rows columns', category: 'Structures' },
  { name: 'cases', latex: '\\begin{cases}#? & \\text{if } #? \\\\ #? & \\text{otherwise}\\end{cases}', preview: '\\begin{cases}x&x>0\\\\0&x\\leq0\\end{cases}', keywords: 'piecewise function conditions', category: 'Structures' },
  { name: 'aligned equations', latex: '\\begin{aligned}#? &= #? \\\\ &= #?\\end{aligned}', preview: '\\begin{aligned}a&=b\\\\&=c\\end{aligned}', keywords: 'derivation multiline proof align', category: 'Structures' },
  { name: 'set builder', latex: '\\left\\{ #? \\mid #? \\right\\}', preview: '\\{x\\mid P(x)\\}', keywords: 'such that collection condition', category: 'Structures' },
  { name: 'vector', latex: '\\vec{#0}', preview: '\\vec{v}', keywords: 'arrow linear algebra', category: 'Structures' },
  { name: 'norm', latex: '\\left\\lVert #0 \\right\\rVert', preview: '\\lVert v\\rVert', keywords: 'magnitude length absolute', category: 'Structures' },
  { name: 'absolute value', latex: '\\left|#0\\right|', preview: '|x|', keywords: 'magnitude modulus', category: 'Structures' },
  { name: 'inner product', latex: '\\left\\langle #?,#? \\right\\rangle', preview: '\\langle u,v\\rangle', keywords: 'dot angle brackets scalar', category: 'Structures' },
  { name: 'named operator', latex: '\\operatorname{#?}\\left(#0\\right)', preview: '\\operatorname{myop}(x)', keywords: 'custom notation function upright name', category: 'Structures' },
];

function symbols(category: string, entries: [string, string, string][]): MathSymbol[] {
  return entries.map(([name, latex, keywords]) => ({ name, latex, keywords, category }));
}

export const MATH_SYMBOLS: readonly MathSymbol[] = [
  ...structures,
  ...symbols('Sets and logic', [
    ['for all', '\\forall', 'universal every quantifier'], ['there exists', '\\exists', 'existential some quantifier'], ['does not exist', '\\nexists', 'quantifier'],
    ['element of', '\\in', 'belongs membership in'], ['not an element of', '\\notin', 'membership not in'], ['subset', '\\subseteq', 'contained inclusion'], ['strict subset', '\\subsetneq', 'proper inclusion'],
    ['union', '\\cup', 'sets or'], ['intersection', '\\cap', 'sets and'], ['empty set', '\\varnothing', 'null nothing'], ['set difference', '\\setminus', 'minus without'],
    ['natural numbers', '\\mathbb{N}', 'positive integers counting naturals'], ['integers', '\\mathbb{Z}', 'whole numbers'], ['rational numbers', '\\mathbb{Q}', 'fractions rationals'],
    ['real numbers', '\\mathbb{R}', 'reals continuum'], ['complex numbers', '\\mathbb{C}', 'imaginary'], ['power set', '\\mathcal{P}', 'powerset collection'],
    ['and', '\\land', 'conjunction logic wedge'], ['or', '\\lor', 'disjunction logic vee'], ['not', '\\neg', 'negation logic'],
    ['implies', '\\implies', 'then implication arrow'], ['if and only if', '\\iff', 'equivalent equivalence iff'], ['therefore', '\\therefore', 'hence conclusion'],
    ['true', '\\top', 'truth logic'], ['false', '\\bot', 'contradiction bottom'], ['proves', '\\vdash', 'entails turnstile derivation'], ['models', '\\models', 'satisfies entails'],
  ]),
  ...symbols('Relations and arrows', [
    ['equals', '=', 'equality'], ['not equal', '\\neq', 'inequality different'], ['less than or equal', '\\leq', 'at most less equal'], ['greater than or equal', '\\geq', 'at least greater equal'],
    ['approximately equal', '\\approx', 'approximation similar'], ['equivalent', '\\equiv', 'congruence identical'], ['proportional to', '\\propto', 'proportionality'], ['defined as', '\\coloneqq', 'definition assignment colon equals'],
    ['right arrow', '\\to', 'maps function tends approaches'], ['maps to', '\\mapsto', 'function mapping'], ['left arrow', '\\leftarrow', 'from'], ['both arrows', '\\leftrightarrow', 'bijection correspondence'],
    ['injective arrow', '\\hookrightarrow', 'embedding injection'], ['surjective arrow', '\\twoheadrightarrow', 'surjection onto'], ['isomorphic', '\\cong', 'isomorphism congruent'],
    ['much less than', '\\ll', 'small asymptotic'], ['much greater than', '\\gg', 'large asymptotic'], ['perpendicular', '\\perp', 'orthogonal'], ['parallel', '\\parallel', 'parallelism'],
  ]),
  ...symbols('Operators', [
    ['plus minus', '\\pm', 'positive negative'], ['times', '\\times', 'multiply cross cartesian product'], ['dot product', '\\cdot', 'multiply scalar'], ['division', '\\div', 'divide'],
    ['infinity', '\\infty', 'infinite unbounded'], ['partial', '\\partial', 'derivative boundary'], ['gradient', '\\nabla', 'del divergence curl'],
    ['double integral', '\\iint', 'surface calculus'], ['triple integral', '\\iiint', 'volume calculus'], ['contour integral', '\\oint', 'closed curve calculus'],
    ['tensor product', '\\otimes', 'kronecker'], ['direct sum', '\\oplus', 'xor exclusive or'], ['composition', '\\circ', 'function composed'],
    ['factorial', '!', 'permutation'], ['binomial coefficient', '\\binom{#?}{#?}', 'choose combination'], ['ellipsis', '\\ldots', 'dots continuation'], ['vertical dots', '\\vdots', 'ellipsis matrix'], ['diagonal dots', '\\ddots', 'ellipsis matrix'],
    ['determinant', '\\det', 'linear algebra det'], ['logarithm', '\\log', 'log'], ['natural logarithm', '\\ln', 'log base e'], ['exponential', '\\exp', 'e power'],
    ['sine', '\\sin', 'trigonometry'], ['cosine', '\\cos', 'trigonometry'], ['tangent', '\\tan', 'trigonometry'], ['minimum', '\\min', 'smallest'], ['maximum', '\\max', 'largest'],
    ['infimum', '\\inf', 'greatest lower bound'], ['supremum', '\\sup', 'least upper bound'], ['probability', '\\mathbb{P}', 'chance measure'], ['expectation', '\\mathbb{E}', 'expected mean average'],
  ]),
  ...symbols('Greek', [
    ['alpha', '\\alpha', 'greek'], ['beta', '\\beta', 'greek'], ['gamma', '\\gamma', 'greek'], ['delta', '\\delta', 'greek change'], ['epsilon', '\\epsilon', 'greek small error'], ['varepsilon', '\\varepsilon', 'greek epsilon'],
    ['zeta', '\\zeta', 'greek'], ['eta', '\\eta', 'greek'], ['theta', '\\theta', 'greek angle'], ['iota', '\\iota', 'greek'], ['kappa', '\\kappa', 'greek'], ['lambda', '\\lambda', 'greek eigenvalue'],
    ['mu', '\\mu', 'greek mean measure'], ['nu', '\\nu', 'greek'], ['xi', '\\xi', 'greek'], ['omicron', 'o', 'greek'], ['pi', '\\pi', 'greek circle'], ['rho', '\\rho', 'greek density'],
    ['sigma', '\\sigma', 'greek deviation'], ['tau', '\\tau', 'greek'], ['upsilon', '\\upsilon', 'greek'], ['phi', '\\phi', 'greek'], ['varphi', '\\varphi', 'greek phi'], ['chi', '\\chi', 'greek'], ['psi', '\\psi', 'greek'], ['omega', '\\omega', 'greek'],
    ['capital gamma', '\\Gamma', 'greek'], ['capital delta', '\\Delta', 'greek change'], ['capital theta', '\\Theta', 'greek asymptotic'], ['capital lambda', '\\Lambda', 'greek'], ['capital xi', '\\Xi', 'greek'],
    ['capital pi', '\\Pi', 'greek'], ['capital sigma', '\\Sigma', 'greek'], ['capital phi', '\\Phi', 'greek'], ['capital psi', '\\Psi', 'greek'], ['capital omega', '\\Omega', 'greek'],
  ]),
];

export function searchSymbols(query: string, category = 'All'): readonly MathSymbol[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return MATH_SYMBOLS.filter(symbol => (category === 'All' || symbol.category === category) && terms.every(term => `${symbol.name} ${symbol.keywords} ${symbol.latex}`.toLowerCase().includes(term)));
}

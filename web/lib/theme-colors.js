/**
 * 深色 / 亮色两套主题的颜色（tailwind.config.js 读这里）。
 *
 * 每个颜色都写成 CSS 变量（`--c-slate-400: 169 167 161`），Tailwind 类名照旧（text-slate-400、bg-ink-850、bg-rose-500/15…），
 * <html data-theme="light"> 时换成亮色那套值，页面代码不用分两份写。
 *
 * 亮色的规律：
 *   - ink（表面）和 slate（文字）整条反过来：深色里最暗的背景 → 亮色里最亮
 *   - 彩色色阶（rose / emerald / sky …）按 500 对折：text-rose-300 在深色是浅红，在亮色取 700 那档深红，白底上照样看得清
 *   - white 在亮色里是深墨色：各页面 border-white/10、hover:bg-white/5 这类「一层薄薄的亮色」在亮色里变成「一层薄薄的暗色」
 *   - onaccent = 琥珀按钮上的字，两套都是深色
 */
const muted = require('./muted-colors.js');

const DARK = {
  ink: { 950: '#0a0a09', 900: '#0e0e0d', 850: '#1a1a19', 800: '#222221', 700: '#2b2b29', 600: '#363634', 500: '#4b4a47' },
  slate: {
    50: '#f7f6f3', 100: '#ecebe7', 200: '#dcdad5', 300: '#c4c2bc', 400: '#a9a7a1', 500: '#7d7b76',
    600: '#5f5e5a', 700: '#42413e', 800: '#2b2b29', 900: '#1c1c1b', 950: '#121211',
  },
  boar: { DEFAULT: '#e0a33a', 100: '#fdf0d5', 200: '#f9dda3', 300: '#f0c070', 400: '#e8b04c', 500: '#e0a33a', 600: '#c2861f' },
  white: '#ffffff',
};

const LIGHT = {
  // 页面 900 比卡片 850 暗一档，卡片和背景分得开；800 / 700 / 600 是悬停、选中、内嵌的一层层加深
  ink: { 950: '#ffffff', 900: '#eeede8', 850: '#fbfaf8', 800: '#f1f0ec', 700: '#e7e5e0', 600: '#dcdad4', 500: '#c6c4bd' },
  slate: {
    50: '#121211', 100: '#1c1c1a', 200: '#2c2b29', 300: '#3f3e3b', 400: '#5c5b57', 500: '#7a7873',
    600: '#9c9a94', 700: '#bcbab4', 800: '#d8d6d0', 900: '#e9e7e2', 950: '#f4f3ef',
  },
  // 琥珀当文字用时要更深才看得清；按钮底色（500）不变
  boar: { DEFAULT: '#e0a33a', 100: '#5c3f0c', 200: '#744f10', 300: '#8f6115', 400: '#a3701a', 500: '#e0a33a', 600: '#c2861f' },
  white: '#1c1b18',
};

const FOLD = { 50: 950, 100: 900, 200: 800, 300: 700, 400: 600, 500: 500, 600: 400, 700: 300, 800: 200, 900: 100, 950: 50 };

const triplet = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(' ');
const ref = name => `rgb(var(--c-${name}) / <alpha-value>)`;

const tailwindColors = { onaccent: '#17130a' };
const dark = {};
const light = {};

function add(name, darkHex, lightHex, key) {
  dark[`--c-${name}`] = triplet(darkHex);
  light[`--c-${name}`] = triplet(lightHex);
  return ref(name);
}

for (const palette of ['ink', 'slate', 'boar']) {
  tailwindColors[palette] = {};
  for (const shade of Object.keys(DARK[palette])) {
    const name = shade === 'DEFAULT' ? palette : `${palette}-${shade}`;
    tailwindColors[palette][shade] = add(name, DARK[palette][shade], LIGHT[palette][shade]);
  }
}
tailwindColors.white = add('white', DARK.white, LIGHT.white);

for (const [palette, shades] of Object.entries(muted)) {
  tailwindColors[palette] = {};
  for (const shade of Object.keys(shades)) {
    tailwindColors[palette][shade] = add(`${palette}-${shade}`, shades[shade], shades[FOLD[shade]] ?? shades[shade]);
  }
}

module.exports = { tailwindColors, darkVars: dark, lightVars: light };

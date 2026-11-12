// 自托管 Noto Sans SC / KR 可变字体（@fontsource-variable，按 unicode-range 切片，只下载页面用到的字），
// Windows / Linux / Mac 用同一套字形，不再各自落到微软雅黑 / 思源黑体 / 苹方。后面的系统字体只是加载前的兜底。
const FONT_STACK = [
  'Noto Sans SC Variable',
  'Noto Sans KR Variable',
  'system-ui',
  '-apple-system',
  'BlinkMacSystemFont',
  'Segoe UI',
  'Roboto',
  'Helvetica Neue',
  'Arial',
  'PingFang SC',
  'Hiragino Sans GB',
  'Microsoft YaHei',
  'Noto Sans CJK SC',
  'Noto Sans SC',
  'sans-serif',
];

const plugin = require('tailwindcss/plugin');
const { tailwindColors, darkVars, lightVars } = require('./lib/theme-colors.js');

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}', './lib/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // 颜色全部走 CSS 变量，深色 / 亮色两套值见 lib/theme-colors.js；
      // 彩色色阶（rose / emerald / sky …）是饱和度减半的版本，见 lib/muted-colors.js
      colors: tailwindColors,
      // 边框里的 white/xx（各页面的细线）在亮色主题乘上 --border-boost，白底上的线不至于太淡
      borderColor: { white: 'rgb(var(--c-white) / calc(<alpha-value> * var(--border-boost, 1)))' },
      // 正文：自托管的 Noto Sans（见 FONT_STACK）。
      // font-mono：IBM Plex Mono（自托管，只带拉丁字符），用在价格、装等、时间、单号、箱子编号；
      // 里面的中文 / 韩文落回 Noto Sans。
      fontFamily: {
        sans: FONT_STACK,
        mono: ['IBM Plex Mono', ...FONT_STACK],
      },
    },
  },
  plugins: [
    plugin(({ addBase }) => addBase({ ':root': darkVars, ':root[data-theme="light"]': lightVars })),
  ],
};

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

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}', './lib/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: {
          950: '#070b14',
          900: '#0b1220',
          850: '#0f172a',
          800: '#131d33',
          700: '#1b2742',
          600: '#26345a',
          500: '#3a4a74',
        },
        boar: {
          DEFAULT: '#e0a33a',
          100: '#fdf0d5',
          200: '#f9dda3',
          300: '#f5c877',
          400: '#f0b955',
          500: '#e0a33a',
          600: '#c2861f',
        },
      },
      // 全站一种字体：自托管的 Noto Sans（见 FONT_STACK）。
      // font-mono 不再是等宽字体（以前 JetBrains Mono 没加载，回落成 Courier / Consolas，数字和正文不是一套字体），
      // 而是同一套字体 + 等宽数字（globals.css 里的 tabular-nums），表格里数字照样对齐。
      fontFamily: {
        sans: FONT_STACK,
        mono: FONT_STACK,
      },
    },
  },
  plugins: [],
};

import type { Metadata } from 'next';
import '@fontsource-variable/noto-sans-sc';
import '@fontsource-variable/noto-sans-kr';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import './globals.css';
import { ToastProvider } from '@/components/ui';
import { LangGate } from '@/components/lang-gate';
import { THEME_INIT_SCRIPT } from '@/components/theme-switch';

export const metadata: Metadata = {
  title: 'Boar Army Regear',
  description: 'Boar Army Regear / Attendance',
  icons: { icon: '/favicon.png' },
};

/**
 * 浏览器自带翻译（Chrome 的 Google 翻译等）会把文字节点换成 <font>，React 之后再删 / 插这些节点就会抛
 * removeChild / insertBefore 的错，整个页面变成「Application error」。
 * 这里让这两个方法在父节点对不上时不抛错（React issue #11538 的通用做法），翻译照样能用。
 */
const TRANSLATE_GUARD = `(function(){if(typeof Node!=='function'||!Node.prototype)return;var r=Node.prototype.removeChild;Node.prototype.removeChild=function(c){if(c.parentNode!==this){return c}return r.apply(this,arguments)};var i=Node.prototype.insertBefore;Node.prototype.insertBefore=function(n,ref){if(ref&&ref.parentNode!==this){return n}return i.apply(this,arguments)}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: TRANSLATE_GUARD }} />
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="antialiased">
        <LangGate>
          <ToastProvider>{children}</ToastProvider>
        </LangGate>
      </body>
    </html>
  );
}

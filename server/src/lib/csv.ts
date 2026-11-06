import type { Response } from 'express';

/**
 * 文字开头是 = + - @ Tab 回车的，Excel / WPS 会当公式算（成员填的备注、名字可能被拿来注入公式）：前面加个 ' 当文字。
 * 数字（包括字符串形式的负数 "-10"）照旧。
 */
export function neutralizeFormula(text: string): string {
  if (!/^[=+\-@\t\r]/.test(text) || /^-?\d+(\.\d+)?$/.test(text)) return text;
  return `'${text}`;
}

/** 导出 CSV（带 UTF-8 BOM，Excel 直接打开不乱码） */
export function sendCsv(res: Response, filename: string, header: string[], rows: Array<Array<string | number | null | undefined>>): void {
  const escape = (value: string | number | null | undefined) => {
    const text = value === null || value === undefined ? '' : typeof value === 'number' ? String(value) : neutralizeFormula(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const body = [header, ...rows].map(row => row.map(escape).join(',')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.send(`﻿${body}`);
}

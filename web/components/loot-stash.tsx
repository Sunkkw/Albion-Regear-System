"use client";

import clsx from "clsx";
import { ImagePlus, MapPin, Swords, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { tr, getLang } from "@/lib/i18n";
import { useApi } from "@/lib/api";
import { compressImage } from "@/lib/image";
import { silverShort, utc } from "@/lib/format";
import { Lightbox } from "@/components/attendance";
import { ErrorBox, Loading, Modal, useToast } from "@/components/ui";

/** 滞留在外的 loot：Looter 登记（哪场 CTA、哪张图、截图），以后带回来了在下面更新。不影响对账。 */

export type StashStatus = "pending" | "stashed" | "returned";

export interface StashUpdate {
  id: string;
  /** Looter 那边看管理的更新：后端不给名字（空字符串） */
  authorName: string;
  staff: boolean;
  text: string;
  images: string[];
  status: StashStatus | null;
  createdAt: string;
}

export interface LootStash {
  id: string;
  memberId: string;
  memberName: string;
  /** 管理替人登记时是管理的名字；自己登记的为 null */
  createdByName: string | null;
  ctaEventId: string | null;
  ctaTitle: string;
  date: string;
  startAt: string;
  zone: string;
  value: number | null;
  note: string | null;
  images: string[];
  status: StashStatus;
  /** 7 天没更新 */
  stale: boolean;
  lastUpdateAt: string;
  closedAt: string | null;
  closedByName: string | null;
  createdAt: string;
  updates: StashUpdate[];
}

export const STASH_STATUS_LABELS: Record<StashStatus, string> = {
  pending: tr("待确认"),
  stashed: tr("滞留在外"),
  returned: tr("已带回"),
};
const STATUS_CLASS: Record<StashStatus, string> = {
  pending: "bg-sky-500/15 text-sky-300",
  stashed: "bg-amber-500/15 text-amber-300",
  returned: "bg-emerald-500/15 text-emerald-300",
};

export function StashStatusChip({ status }: { status: StashStatus }) {
  return (
    <span className={clsx("chip", STATUS_CLASS[status])}>
      {STASH_STATUS_LABELS[status]}
    </span>
  );
}

export const STASH_IMAGES_MAX = 4;

/** 发表单（带截图，multipart）；失败抛错 */
export async function sendStashForm(
  url: string,
  fields: Record<string, string>,
  files: File[],
) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  for (const file of files) form.append("images", await compressImage(file));
  const response = await fetch(url, {
    method: "POST",
    body: form,
    credentials: "include",
    headers: { "X-Lang": getLang() },
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(data.error ?? tr("提交失败"));
  return data;
}

/** 草稿：存在 localStorage，手滑关掉窗口 / 刷新页面也不丢；提交成功后清掉 */
function useDraft<T extends object>(key: string, empty: T) {
  const storageKey = `loot-stash-draft:${key}`;
  const [draft, setDraft] = useState<T>(() => {
    if (typeof window === "undefined") return empty;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      return saved && typeof saved === "object"
        ? { ...empty, ...saved }
        : empty;
    } catch {
      return empty;
    }
  });
  useEffect(() => {
    try {
      const filled = Object.values(draft).some(
        (v) => v !== "" && v !== false && v != null,
      );
      if (filled) localStorage.setItem(storageKey, JSON.stringify(draft));
      else localStorage.removeItem(storageKey);
    } catch {
      // 隐私模式等存不了就算了，内存里还在
    }
  }, [storageKey, draft]);
  const set = <K extends keyof T>(k: K, v: T[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));
  const reset = () => setDraft(empty);
  return [draft, set, reset] as const;
}

/** 选图 + 在输入框里 Ctrl+V 粘贴；返回 [文件, 添加, 删除, 清空] */
function useShots(max: number) {
  const toast = useToast();
  const [files, setFiles] = useState<Array<{ file: File; url: string }>>([]);
  useEffect(() => () => files.forEach((f) => URL.revokeObjectURL(f.url)), []); // eslint-disable-line react-hooks/exhaustive-deps
  const add = (list: File[]) => {
    const images = list.filter((f) => f.type.startsWith("image/"));
    if (images.length < list.length) toast.error(tr("只能上传图片"));
    if (images.some((f) => f.size > 25 * 1024 * 1024))
      return toast.error(tr("图片最大 25MB"));
    setFiles((prev) => {
      const room = max - prev.length;
      if (images.length > room) toast.error(tr("截图最多 {0} 张", max));
      return [
        ...prev,
        ...images
          .slice(0, Math.max(room, 0))
          .map((file) => ({ file, url: URL.createObjectURL(file) })),
      ];
    });
  };
  const remove = (i: number) =>
    setFiles((prev) => {
      URL.revokeObjectURL(prev[i].url);
      return prev.filter((_, j) => j !== i);
    });
  const clear = () =>
    setFiles((prev) => {
      prev.forEach((f) => URL.revokeObjectURL(f.url));
      return [];
    });
  const onPaste = (e: React.ClipboardEvent) => {
    const pasted = [...e.clipboardData.items]
      .filter((i) => i.type.startsWith("image/"))
      .map((i) => i.getAsFile())
      .filter((f): f is File => Boolean(f));
    if (!pasted.length) return;
    e.preventDefault();
    e.stopPropagation();
    add(
      pasted.map(
        (f) => new File([f], `paste-${Date.now()}.png`, { type: f.type }),
      ),
    );
  };
  return { files, add, remove, clear, onPaste, max };
}

function ShotRow({
  shots,
  big = false,
}: {
  shots: ReturnType<typeof useShots>;
  big?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {shots.files.map((f, i) => (
        <div key={f.url} className="relative">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={f.url}
            alt={tr("截图预览")}
            className={clsx(
              "rounded object-cover",
              big ? "h-20 w-28" : "h-12 w-16",
            )}
          />
          <button
            className="absolute right-0.5 top-0.5 rounded bg-black/70 p-0.5 text-slate-200 hover:text-rose-300"
            onClick={() => shots.remove(i)}
            aria-label={tr("移除")}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
      {shots.files.length < shots.max && (
        <label
          className={clsx(
            "cursor-pointer",
            big
              ? "flex h-20 w-28 flex-col items-center justify-center gap-1 rounded border border-dashed border-white/20 text-xs text-slate-400 hover:border-boar-500"
              : "btn-ghost btn-sm",
          )}
        >
          <ImagePlus className={big ? "h-5 w-5" : "h-4 w-4"} />
          {big ? tr("上传 / Ctrl+V") : tr("截图")}
          <input
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => {
              shots.add([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
        </label>
      )}
    </div>
  );
}

function Thumbs({
  images,
  onView,
  small = false,
}: {
  images: string[];
  onView: (url: string) => void;
  small?: boolean;
}) {
  if (!images.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {images.map((url) => (
        <button key={url} type="button" onClick={() => onView(url)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={url}
            alt={tr("截图")}
            loading="lazy"
            className={clsx(
              "rounded border border-white/[0.12] object-cover hover:border-boar-500",
              small ? "h-14 w-20" : "h-20 w-28",
            )}
          />
        </button>
      ))}
    </div>
  );
}

/** 一行摘要：哪场、哪张图、估值 */
export function StashSummary({
  stash,
  showMember,
}: {
  stash: LootStash;
  showMember?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {showMember && (
        <span className="font-medium text-slate-100">{stash.memberName}</span>
      )}
      <span className="flex items-center gap-1 text-slate-200">
        <Swords className="h-3.5 w-3.5 text-slate-500" />
        {stash.ctaTitle}
        <span className="font-mono text-xs text-slate-500">{stash.date}</span>
      </span>
      <span className="flex items-center gap-1 text-slate-200">
        <MapPin className="h-3.5 w-3.5 text-slate-500" />
        {stash.zone}
      </span>
      {stash.value !== null && (
        <span className="text-slate-300">
          {tr("约 {0}", silverShort(stash.value))}
        </span>
      )}
      <StashStatusChip status={stash.status} />
      {stash.stale && (
        <span className="chip bg-amber-500/10 text-amber-200">
          {tr("7 天没更新")}
        </span>
      )}
    </div>
  );
}

/** 管理一键改状态：点了就提交（输入框里写的字和截图一起带上） */
const STAFF_STATUS_BUTTONS: Array<{
  status: StashStatus;
  label: () => string;
}> = [
  { status: "stashed", label: () => tr("标滞留在外") },
  { status: "returned", label: () => tr("标已带回") },
];

/**
 * 一条登记：摘要、登记时的截图和备注、下面的更新记录、更新输入框。
 * staffView = 管理看：「标滞留在外」「标已带回」两个按钮一点就提交；Looter 看：可以勾「东西已带回」。没提交的文字存草稿。
 */
export function StashCard({
  stash,
  staffView,
  onChanged,
  onDelete,
}: {
  stash: LootStash;
  staffView: boolean;
  onChanged: () => void;
  onDelete?: () => void;
}) {
  const toast = useToast();
  const shots = useShots(STASH_IMAGES_MAX);
  const [draft, setDraft, resetDraft] = useDraft(
    `update:${staffView ? "staff" : "me"}:${stash.id}`,
    { text: "" },
  );
  const text = draft.text;
  const setText = (v: string) => setDraft("text", v);
  const [returned, setReturned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);

  const submit = async (status: StashStatus | "" = "") => {
    setBusy(true);
    try {
      const url = staffView
        ? `/api/admin/loot/stashes/${stash.id}/updates`
        : `/api/loot/stashes/${stash.id}/updates`;
      await sendStashForm(
        url,
        staffView
          ? { text, status }
          : { text, returned: returned ? "true" : "" },
        shots.files.map((f) => f.file),
      );
      resetDraft();
      setReturned(false);
      shots.clear();
      toast.ok(tr("已更新"));
      onChanged();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={clsx("card p-4", stash.stale && "ring-1 ring-amber-500/30")}
    >
      <div className="flex flex-wrap items-start gap-2 text-sm">
        <div className="min-w-0 flex-1">
          <StashSummary stash={stash} showMember={staffView} />
          <div className="mt-1 text-xs text-slate-500">
            {tr("登记于 {0}", utc(stash.createdAt))}
            {stash.createdByName &&
              ` · ${tr("{0} 替他登记", stash.createdByName)}`}
            {stash.closedAt &&
              ` · ${tr("{0} 了结", utc(stash.closedAt))}${stash.closedByName ? `（${stash.closedByName}）` : ""}`}
          </div>
        </div>
        {onDelete && (
          <button className="btn-ghost btn-sm" onClick={onDelete}>
            {tr("删除")}
          </button>
        )}
      </div>
      {stash.note && (
        <div className="mt-2 whitespace-pre-wrap break-words text-sm text-slate-300">
          {stash.note}
        </div>
      )}
      <Thumbs images={stash.images} onView={setViewing} />

      {stash.updates.length > 0 && (
        <div className="mt-3 space-y-2 border-t border-white/[0.06] pt-3">
          {stash.updates.map((u) => {
            const mine = u.staff === staffView;
            return (
              <div
                key={u.id}
                className={clsx("flex", mine ? "justify-end" : "justify-start")}
              >
                <div
                  className={clsx(
                    "max-w-[85%] rounded-lg px-3 py-2 text-sm",
                    mine
                      ? "bg-boar-500/15 text-slate-100"
                      : "bg-white/[0.06] text-slate-200",
                  )}
                >
                  <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                    {u.authorName && (
                      <span className="font-medium text-slate-300">
                        {u.authorName}
                      </span>
                    )}
                    {u.staff && (
                      <span className="chip bg-boar-500/15 px-1 py-0 text-[10px] text-boar-300">
                        {tr("管理")}
                      </span>
                    )}
                    <span>{utc(u.createdAt)}</span>
                    {u.status && (
                      <span>
                        → <StashStatusChip status={u.status} />
                      </span>
                    )}
                  </div>
                  {u.text && (
                    <div className="whitespace-pre-wrap break-words">
                      {u.text}
                    </div>
                  )}
                  <Thumbs images={u.images} onView={setViewing} small />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-3 rounded-lg border border-white/[0.08] bg-white/[0.02] p-3">
        <textarea
          className="input min-h-[56px]"
          value={text}
          maxLength={1000}
          onChange={(e) => setText(e.target.value)}
          onPaste={shots.onPaste}
          placeholder={
            staffView
              ? tr("写给 Looter：比如 已确认 / 请补带回的截图")
              : tr("更新：比如 带回了一半，剩下的还在走私据点")
          }
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <ShotRow shots={shots} />
          {staffView ? (
            <div className="ml-auto flex flex-wrap gap-2">
              {STAFF_STATUS_BUTTONS.filter(
                (b) => b.status !== stash.status,
              ).map((b) => (
                <button
                  key={b.status}
                  className="btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => submit(b.status)}
                >
                  {b.label()}
                </button>
              ))}
            </div>
          ) : (
            stash.status !== "returned" && (
              <label className="flex items-center gap-1.5 text-sm text-slate-300">
                <input
                  type="checkbox"
                  checked={returned}
                  onChange={(e) => setReturned(e.target.checked)}
                />
                {tr("东西已经全部带回")}
              </label>
            )
          )}
          <button
            className={clsx(
              "btn-sm",
              staffView ? "btn-ghost" : "btn-primary ml-auto",
            )}
            disabled={
              busy || (!text.trim() && !shots.files.length && !returned)
            }
            onClick={() => submit()}
          >
            {tr("提交更新")}
          </button>
        </div>
      </div>
      <Lightbox src={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}

interface StashOptions {
  ctas: Array<{ id: string; title: string; startTime: string }>;
  zones: Array<{ name: string; type: string | null; tier: number | null }>;
}

/** 新登记：哪场 CTA、哪张图（必填），估值、备注（选填），截图（至少一张） */
export function StashCreateModal({
  open,
  onClose,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const options = useApi<StashOptions>(open ? "/loot/stashes/options" : null);
  // 手滑点到窗口外 / Esc / 关掉页面都不丢：文字存草稿，截图留在内存里（窗口没卸载）；只有登记成功或点「清空」才清
  const [draft, setField, resetDraft] = useDraft("create", {
    ctaId: "",
    zone: "",
    value: "",
    note: "",
  });
  const { ctaId, zone, value, note } = draft;
  const setCtaId = (v: string) => setField("ctaId", v);
  const setZone = (v: string) => setField("zone", v);
  const setValue = (v: string) => setField("value", v);
  const setNote = (v: string) => setField("note", v);
  const shots = useShots(STASH_IMAGES_MAX);
  const hasDraft = !!(ctaId || zone || value || note || shots.files.length);
  const [busy, setBusy] = useState(false);
  const zoneNames = useMemo(
    () => (options.data?.zones ?? []).map((z) => z.name),
    [options.data],
  );

  useEffect(() => {
    if (!open) return;
    // 打开窗口时在哪都能 Ctrl+V 贴截图
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find((i) =>
        i.type.startsWith("image/"),
      );
      const f = item?.getAsFile();
      if (f)
        shots.add([new File([f], `paste-${Date.now()}.png`, { type: f.type })]);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const clearDraft = () => {
    resetDraft();
    shots.clear();
  };
  const submit = async () => {
    if (!ctaId) return toast.error(tr("请选是哪一场 CTA"));
    if (!zone.trim()) return toast.error(tr("请选地图"));
    if (!shots.files.length) return toast.error(tr("请至少上传一张截图"));
    setBusy(true);
    try {
      await sendStashForm(
        "/api/loot/stashes",
        { ctaEventId: ctaId, zone: zone.trim(), value, note },
        shots.files.map((f) => f.file),
      );
      toast.ok(tr("已登记"));
      clearDraft();
      onClose();
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={tr("登记滞留在外的 loot")}
      footer={
        <>
          {hasDraft && (
            <button
              className="btn-ghost mr-auto text-slate-400"
              onClick={clearDraft}
            >
              {tr("清空")}
            </button>
          )}
          <button className="btn-ghost" onClick={onClose}>
            {tr("先关掉（草稿会留着）")}
          </button>
          <button className="btn-primary" disabled={busy} onClick={submit}>
            {tr("登记")}
          </button>
        </>
      }
    >
      {options.error && (
        <ErrorBox error={options.error} onRetry={options.reload} />
      )}
      {options.loading && !options.data && <Loading />}
      {options.data && (
        <div className="space-y-3">
          <label className="block">
            <span className="label">{tr("哪一场 CTA")}</span>
            <select
              className="input"
              value={ctaId}
              onChange={(e) => setCtaId(e.target.value)}
            >
              <option value="">{tr("选一场（最近 14 天）")}</option>
              {options.data.ctas.map((c) => (
                <option key={c.id} value={c.id}>
                  {utc(c.startTime)} · {c.title}
                </option>
              ))}
            </select>
            {options.data.ctas.length === 0 && (
              <span className="mt-1 block text-xs text-slate-500">
                {tr("最近 14 天没有 CTA")}
              </span>
            )}
          </label>
          <label className="block">
            <span className="label">{tr("留在哪张图")}</span>
            <input
              className="input"
              list="stash-zone-names"
              value={zone}
              onChange={(e) => setZone(e.target.value)}
              placeholder={tr("输入几个字母选地图，例如 Avalanche / Caerleon")}
              autoComplete="off"
            />
            <datalist id="stash-zone-names">
              {zoneNames.map((n) => (
                <option key={n} value={n} />
              ))}
            </datalist>
          </label>
          <label className="block">
            <span className="label">{tr("估值（选填）")}</span>
            <input
              className="input"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={tr("例如 20M")}
            />
          </label>
          <label className="block">
            <span className="label">{tr("备注（选填）")}</span>
            <textarea
              className="input min-h-[64px]"
              value={note}
              maxLength={1000}
              onChange={(e) => setNote(e.target.value)}
              onPaste={shots.onPaste}
              placeholder={tr("比如 在走私据点的银行里，一半带回来了")}
            />
          </label>
          <div>
            <div className="label">
              {tr("截图")} · {shots.files.length} / {STASH_IMAGES_MAX}
            </div>
            <ShotRow shots={shots} big />
          </div>
        </div>
      )}
    </Modal>
  );
}

/** 管理端两个页面之间切换：登记列表 / 疑似已带回 */
export function StashAdminNav({ current }: { current: "list" | "returns" }) {
  const items = [
    { href: "/admin/loot-stash", key: "list", label: tr("滞留登记") },
    {
      href: "/admin/loot-stash/returns",
      key: "returns",
      label: tr("疑似已带回"),
    },
  ] as const;
  return (
    <div className="glass mb-4 inline-flex gap-0.5 rounded-[10px] p-0.5">
      {items.map((i) => (
        <a
          key={i.key}
          href={i.href}
          className={clsx(
            "flex min-h-[32px] items-center rounded-lg px-3.5 text-sm transition-colors duration-150",
            current === i.key
              ? "bg-ink-600 text-slate-100 shadow-[inset_0_0_0_1px_rgb(var(--c-white)/0.08)]"
              : "text-slate-400 hover:text-slate-100",
          )}
        >
          {i.label}
        </a>
      ))}
    </div>
  );
}

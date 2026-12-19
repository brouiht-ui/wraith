// Two languages. Simplified Chinese is the default; English strings are the keys.
import { Fragment, useSyncExternalStore, type ReactNode } from "react";
import app from "./i18n/zh.app.ts";
import agents from "./i18n/zh.agents.ts";
import project from "./i18n/zh.project.ts";
import hero from "./i18n/zh.hero.ts";

export type Lang = "zh" | "en";
const STORE = "wraith.lang";
const zh: Record<string, string> = { ...hero, ...project, ...agents, ...app };

const saved = (): Lang => { try { return localStorage.getItem(STORE) === "en" ? "en" : "zh"; } catch { return "zh"; } };
let lang: Lang = saved();
const listeners = new Set<() => void>();

const TITLE = "Wraith — private balances for BNB Chain";
const DESCRIPTION = "Private balances for people and AI agents on BNB Chain. Encrypted amounts, post-quantum one-time accounts, agent budgets with a hidden daily limit.";

/** Translate. `{0}`, `{1}`… are filled from `vars`. A string with no Chinese entry stays English. */
export function t(en: string, ...vars: (string | number)[]): string {
  const text = lang === "zh" ? zh[en] ?? en : en;
  return vars.length ? text.replace(/\{(\d+)\}/g, (_, i) => String(vars[Number(i)] ?? "")) : text;
}

/** Translate a heading whose lines are separated by "\n", keeping the line breaks. */
export function tl(en: string, ...vars: (string | number)[]): ReactNode {
  return t(en, ...vars).split("\n").map((line, i) => <Fragment key={i}>{i > 0 && <br />}{line}</Fragment>);
}

function apply() {
  document.documentElement.lang = lang === "zh" ? "zh-Hans" : "en";
  document.title = t(TITLE);
  document.querySelector('meta[name="description"]')?.setAttribute("content", t(DESCRIPTION));
}
apply();

export const getLang = () => lang;
export function setLang(next: Lang) {
  if (next === lang) return;
  lang = next;
  try { localStorage.setItem(STORE, next); } catch { /* private mode: the choice lasts for this visit */ }
  apply();
  listeners.forEach((f) => f());
}
const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
/** Re-render the caller (and so everything under it) when the language changes. */
export const useLang = () => useSyncExternalStore(subscribe, getLang);

/** Locale for dates. */
export const locale = () => (lang === "zh" ? "zh-CN" : "en-GB");

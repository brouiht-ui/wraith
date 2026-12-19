import { t } from "./i18n.tsx";

export default function XProfile({ compact = false }: { compact?: boolean }) {
  return <a href="https://x.com/WraithBNB" target="_blank" rel="noopener noreferrer"
    aria-label={t("Follow @WraithBNB on X")}>{compact ? "X" : "@WraithBNB"} ↗</a>;
}

import { conversationFingerprint } from '@/features/diagnostics/target';
import type { runScrollProbe } from '@/features/diagnostics/scrollProbe';

const start = document.querySelector<HTMLButtonElement>('#start')!;
const save = document.querySelector<HTMLButtonElement>('#save')!;
const status = document.querySelector<HTMLParagraphElement>('#status')!;
const target = document.querySelector<HTMLParagraphElement>('#target')!;
const binding = /^#(\d+):([0-9a-f]{64})$/.exec(location.hash);
const tabId = Number(binding?.[1]);
const fingerprint = binding?.[2];
let report: Awaited<ReturnType<typeof runScrollProbe>> | undefined;

async function getTarget() {
  if (!Number.isSafeInteger(tabId) || !fingerprint) throw new Error();
  const tab = await browser.tabs.get(tabId);
  if (!tab.url || (await conversationFingerprint(tab.url)) !== fingerprint) throw new Error();
  return tab;
}

const unavailable =
  '元の ChatGPT 会話を確認できません。対象の会話タブから診断を開き直してください。';
async function showTarget() {
  try {
    const tab = await getTarget();
    target.textContent = `対象タブ ${tabId} · ${tab.title || 'ChatGPT の会話'}`;
    start.disabled = false;
  } catch {
    target.textContent = unavailable;
    start.disabled = true;
  }
}
void showTarget();

start.addEventListener('click', async () => {
  start.disabled = true;
  save.disabled = true;
  report = undefined;
  document.title = '計測中 | ScanWeb';
  status.textContent = '計測中です。会話タブを表示したままお待ちください。';
  try {
    const tab = await getTarget();
    await browser.windows.update(tab.windowId, { focused: true });
    await browser.tabs.update(tabId, { active: true });
    await browser.scripting.executeScript({
      target: { tabId },
      files: ['/scroll-capture-agent.js'],
    });
    const [injection] = await browser.scripting.executeScript({
      target: { tabId },
      func: (expectedFingerprint: string | undefined) => {
        const scope = globalThis as typeof globalThis & {
          scanWebRunScrollProbe?: typeof runScrollProbe;
        };
        return scope.scanWebRunScrollProbe?.(3000, 450, 480000, expectedFingerprint);
      },
      args: [fingerprint],
    });
    if (!injection?.result) throw new Error();
    report = injection.result;
    save.disabled = false;
    const failure = 'failure' in report ? report.failure : null;
    const reasons = 'incompleteReasons' in report ? report.incompleteReasons : [];
    const detail = failure
      ? ` / ${failure.stage} / ${failure.reason}`
      : reasons.length
        ? ` / ${reasons.join(', ')}`
        : '';
    status.textContent =
      report.status === 'completed'
        ? '計測が終了し、スクロール位置を復元しました。'
        : `計測または復元を確認できませんでした（${report.status}${detail}）。JSON に記録された状態を確認してください。`;
  } catch {
    status.textContent =
      '診断を実行できませんでした。対象の会話タブが開いているか確認してください。';
  } finally {
    document.title = '診断結果 | ScanWeb';
    await showTarget();
  }
});

save.addEventListener('click', async () => {
  if (!report) return;
  const data = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(data);
  save.disabled = true;
  try {
    await browser.downloads.download({
      url,
      filename: 'scanweb-scroll-diagnostics.json',
      saveAs: true,
    });
  } catch {
    status.textContent = 'JSON の保存を完了できませんでした。';
  } finally {
    URL.revokeObjectURL(url);
    save.disabled = false;
  }
});

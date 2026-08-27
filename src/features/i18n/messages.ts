export type Locale = 'ja' | 'en';

export const LOCALE_STORAGE_KEY = 'scanweb.locale';

export const messages = {
  ja: {
    'app.name': 'Scan Web',
    'popup.subtitle': 'ページを開いてキャプチャし、画像またはPDFで保存します',
    'popup.urlLabel': '表示するURL',
    'popup.openUrl': 'URLを開く',
    'popup.opening': '開いています…',
    'popup.full': '全体',
    'popup.capturing': 'キャプチャ中…',
    'popup.region': '部分選択',
    'popup.waitingSelection': '選択待機…',
    'popup.opened': 'URLを開きました',
    'popup.capturingFull': '全体をキャプチャしています…',
    'popup.selectRegionHint': 'ドラッグ選択、または Ctrl＋要素ハイライト→右クリックでスキャン',
    'popup.failed': '処理に失敗しました',
    'popup.language': '言語',

    'preview.title': 'キャプチャ確認',
    'preview.loading': '読み込み中…',
    'preview.untitled': '(タイトルなし)',
    'preview.modeFull': '全体',
    'preview.modeRegion': '部分選択',
    'preview.imageAlt': 'キャプチャ結果',
    'preview.format': '保存形式',
    'preview.formatJpeg': '画像 (JPEG・小さめ)',
    'preview.formatPng': '画像 (PNG・高品質)',
    'preview.formatPdf': 'PDF',
    'preview.quality': '解像度 / 品質',
    'preview.destination': '保存先',
    'preview.destAsk': '毎回場所を選ぶ',
    'preview.destAskHint': '保存ダイアログでフォルダとファイル名を指定',
    'preview.destDownloads': 'ダウンロードフォルダへ保存',
    'preview.destDownloadsHint': 'サブフォルダ名を指定可能',
    'preview.subdir': 'サブフォルダ（Downloads 配下）',
    'preview.fileName': 'ファイル名',
    'preview.save': '保存する',
    'preview.saving': '保存中…',
    'preview.saved': '保存しました（約 {size}）',
    'preview.saveFailed': '保存に失敗しました',
    'preview.hint':
      'OCR向けはグレースケール＋やや高め品質です。長いページの PDF は自動で複数ページに分割されます。',
    'preview.missingId': 'キャプチャIDが見つかりません',
    'preview.loadFailed':
      'キャプチャデータを読み込めませんでした。もう一度キャプチャしてください。',
    'preview.fetchFailed': 'キャプチャデータの取得に失敗しました',
    'preview.language': '言語',

    'quality.compact.label': 'コンパクト',
    'quality.compact.description': '小さめ。ざっくり確認向け',
    'quality.balanced.label': 'バランス',
    'quality.balanced.description': 'サイズと可読性の中間（推奨）',
    'quality.ocr.label': 'OCR向け',
    'quality.ocr.description': '文字認識向け。やや大きめ',

    'content.regionHint':
      'ドラッグで範囲を選択。端寄せ／ホイールでスクロール可。Ctrlで要素選択（Escでキャンセル）',
    'content.regionHintElement':
      'Ctrl中: ブロック要素のみハイライト → 右クリックでスキャン（テキスト／ラベル等は対象外）',

    'error.noActiveTab': 'アクティブなタブが見つかりません',
    'error.emptyUrl': 'URLを入力してください',
    'error.restrictedPage': 'このページはブラウザの制限によりキャプチャできません',
    'error.noWindow': 'ウィンドウ情報を取得できませんでした',
    'error.invalidRegion': '選択範囲が無効です',
    'error.imageLoad': '画像の読み込みに失敗しました',
    'error.canvas': 'Canvas を初期化できませんでした',
    'error.imageCreate': '画像の生成に失敗しました',
    'error.pdfCreate': 'PDF の生成に失敗しました',
    'error.savePickerUnsupported': 'この環境では保存先選択に対応していません',
    'error.saveCancelled': '保存がキャンセルされました',
    'error.dataUrl': 'Data URL の変換に失敗しました',
  },
  en: {
    'app.name': 'Scan Web',
    'popup.subtitle': 'Open a page, capture it, and save as image or PDF',
    'popup.urlLabel': 'URL to open',
    'popup.openUrl': 'Open URL',
    'popup.opening': 'Opening…',
    'popup.full': 'Full page',
    'popup.capturing': 'Capturing…',
    'popup.region': 'Select area',
    'popup.waitingSelection': 'Waiting…',
    'popup.opened': 'URL opened',
    'popup.capturingFull': 'Capturing the full page…',
    'popup.selectRegionHint': 'Drag to select, or Ctrl + highlight element → right-click to scan',
    'popup.failed': 'Something went wrong',
    'popup.language': 'Language',

    'preview.title': 'Capture preview',
    'preview.loading': 'Loading…',
    'preview.untitled': '(Untitled)',
    'preview.modeFull': 'Full page',
    'preview.modeRegion': 'Selection',
    'preview.imageAlt': 'Captured image',
    'preview.format': 'Format',
    'preview.formatJpeg': 'Image (JPEG, smaller)',
    'preview.formatPng': 'Image (PNG, higher quality)',
    'preview.formatPdf': 'PDF',
    'preview.quality': 'Resolution / Quality',
    'preview.destination': 'Save location',
    'preview.destAsk': 'Ask every time',
    'preview.destAskHint': 'Choose folder and file name in the save dialog',
    'preview.destDownloads': 'Save to Downloads',
    'preview.destDownloadsHint': 'Optional subfolder name',
    'preview.subdir': 'Subfolder (under Downloads)',
    'preview.fileName': 'File name',
    'preview.save': 'Save',
    'preview.saving': 'Saving…',
    'preview.saved': 'Saved (about {size})',
    'preview.saveFailed': 'Failed to save',
    'preview.hint':
      'OCR mode uses grayscale and higher quality. Long-page PDFs are split automatically.',
    'preview.missingId': 'Capture ID not found',
    'preview.loadFailed': 'Could not load capture data. Please capture again.',
    'preview.fetchFailed': 'Failed to fetch capture data',
    'preview.language': 'Language',

    'quality.compact.label': 'Compact',
    'quality.compact.description': 'Smaller file, quick check',
    'quality.balanced.label': 'Balanced',
    'quality.balanced.description': 'Good size/readability (recommended)',
    'quality.ocr.label': 'OCR-friendly',
    'quality.ocr.description': 'Better for text recognition',

    'content.regionHint':
      'Drag to select. Scroll via edges/wheel. Hold Ctrl to pick an element (Esc to cancel)',
    'content.regionHintElement':
      'Ctrl: highlight block elements only → right-click to scan (text/labels excluded)',

    'error.noActiveTab': 'No active tab found',
    'error.emptyUrl': 'Please enter a URL',
    'error.restrictedPage': 'This page cannot be captured due to browser restrictions',
    'error.noWindow': 'Could not get window information',
    'error.invalidRegion': 'Invalid selection area',
    'error.imageLoad': 'Failed to load image',
    'error.imageCreate': 'Failed to create image',
    'error.canvas': 'Failed to initialize canvas',
    'error.pdfCreate': 'Failed to create PDF',
    'error.savePickerUnsupported': 'Save location picker is not supported here',
    'error.saveCancelled': 'Save cancelled',
    'error.dataUrl': 'Failed to convert Data URL',
  },
} as const;

export type MessageKey = keyof typeof messages.ja;

export function detectDefaultLocale(): Locale {
  return 'en';
}

export function t(key: MessageKey, locale: Locale, vars?: Record<string, string | number>): string {
  let text: string = messages[locale][key] ?? messages.ja[key] ?? key;
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
  }
  return text;
}

export function isLocale(value: unknown): value is Locale {
  return value === 'ja' || value === 'en';
}

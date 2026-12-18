import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  hooks: {
    'entrypoints:found': (wxt, entries) => {
      if (wxt.config.browser === 'chrome' && wxt.config.mode === 'diagnostics') return;
      for (let index = entries.length - 1; index >= 0; index--) {
        if (
          ['scroll-diagnostics', 'scroll-capture'].includes(entries[index]?.name ?? '') ||
          (wxt.config.browser !== 'chrome' && entries[index]?.name === 'scroll-capture-agent')
        ) {
          entries.splice(index, 1);
        }
      }
    },
  },
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: '__MSG_extName__',
    description: '__MSG_extDescription__',
    default_locale: 'en',
    // captureVisibleTab は host_permissions(http/https) だけでは不可。
    // Chrome は activeTab または <all_urls> を要求する。
    permissions: ['activeTab', 'scripting', 'storage', 'tabs', 'unlimitedStorage', 'downloads'],
    host_permissions: ['http://*/*', 'https://*/*'],
    action: {
      default_title: '__MSG_extActionTitle__',
    },
  },
});

import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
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

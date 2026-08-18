import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: '__MSG_extName__',
    description: '__MSG_extDescription__',
    default_locale: 'en',
    // activeTab は host_permissions(http/https) と用途が重複するため未使用
    permissions: ['scripting', 'storage', 'tabs', 'unlimitedStorage', 'downloads'],
    host_permissions: ['http://*/*', 'https://*/*'],
    action: {
      default_title: '__MSG_extActionTitle__',
    },
  },
});

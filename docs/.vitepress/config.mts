import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'Linux Kernel & Embedded Notes',
  description: '嵌入式 Linux 内核、网络协议栈与驱动排错实战笔记',

  // 若部署在 <username>.github.io 根仓库，保持 '/'；
  // 若部署在普通项目仓库 <username>.github.io/<repo>/，将此处改为 '/<repo>/'。
  base: '/',

  cleanUrls: true,
  lastUpdated: true,

  head: [
    ['meta', { name: 'theme-color', content: '#2563eb' }],
  ],

  markdown: {
    lineNumbers: false,
  },

  themeConfig: {
    siteTitle: 'Kernel & Net Notes',

    nav: [
      { text: '首页', link: '/' },
      { text: '技术文章', link: '/posts/' },
      { text: '关于', link: '/about' },
    ],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/ArseneWg' },
    ],

    sidebar: {
      '/posts/': [
        {
          text: '文章总览',
          items: [
            { text: '全部文章目录', link: '/posts/' },
          ],
        },
        {
          text: '机器人建图与定位',
          items: [
            {
              text: 'Robot 104 无激光雷达建图两天复盘',
              link: 'https://arsenewg.github.io/notes/robot-mapping-notes/',
              target: '_self',
            },
          ],
        },
        {
          text: '基础知识图解',
          items: [
            {
              text: '零基础图解 Linux 网络核心概念',
              link: '/posts/linux-networking-basics-illustrated',
            },
          ],
        },
        {
          text: '存储与 MMC 驱动实战',
          items: [
            {
              text: '同一张 SD 卡为何只在一个平台卡死 0xf00？',
              link: '/posts/rv1103b-sd-cmd23-card-busy-0xf00',
            },
          ],
        },
        {
          text: '网络与驱动排错实战',
          items: [
            {
              text: 'RK3576 小核跑不满千兆？一次收发不对称的网络排查',
              link: '/posts/rk3576-stmmac-vlan-tso-700mbps',
            },
            {
              text: '嵌入式 Linux 网关排错常被忽略的七个底层细节',
              link: '/posts/rk3576-linux-net-7-hidden-pitfalls',
            },
          ],
        },
        {
          text: '年末随笔',
          items: [
            { text: '致 2026 年的你', link: '/posts/letter-2026' },
          ],
        },
      ],
    },

    outline: {
      level: [2, 3],
      label: '目录导航',
    },

    search: {
      provider: 'local',
      options: {
        translations: {
          button: {
            buttonText: '搜索文章',
            buttonAriaLabel: '搜索文章',
          },
          modal: {
            noResultsText: '没有找到相关内容',
            resetButtonTitle: '清除查询',
            footer: {
              selectText: '选择',
              navigateText: '切换',
              closeText: '关闭',
            },
          },
        },
      },
    },

    docFooter: {
      prev: '上一篇',
      next: '下一篇',
    },

    lastUpdated: {
      text: '最后更新于',
    },

    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '文章目录',
    darkModeSwitchLabel: '主题切换',

    footer: {
      message: '基于 VitePress 构建 · 自动部署于 GitHub Pages',
      copyright: 'Embedded Linux Engineering Notes',
    },
  },
})

import MainLayout from "@/layouts/MainLayout.vue";
import { createRouter, createWebHistory } from "vue-router";
import { useAuthStore } from "@/stores/auth";
import { PERM } from "@/utils/perms";

const routes = [
  {
    path: "/login",
    name: "Login",
    component: () => import("@/views/Login/index.vue"),
    meta: { requiresAuth: false },
  },
  {
    path: "/",
    component: MainLayout,
    meta: { requiresAuth: true },
    children: [
      // 首页懒加载:登录后首屏先出布局壳,再加载 Home(其余页面本来就是懒加载)。
      { path: "", name: "Home", component: () => import("@/views/Home/index.vue") },
      { path: "songs", name: "Songs", component: () => import("@/views/Music/index.vue"), meta: { perm: PERM.LIBRARY_BROWSE } },
      { path: "genres", name: "Genres", component: () => import("@/views/Genres/index.vue"), meta: { perm: PERM.LIBRARY_BROWSE } },
      { path: "keywords", name: "Keywords", component: () => import("@/views/Keywords/index.vue"), meta: { perm: PERM.LIBRARY_BROWSE } },
      { path: "albums", name: "Albums", component: () => import("@/views/Albums/index.vue"), meta: { perm: PERM.LIBRARY_BROWSE } },
      { path: "albums/:id", name: "AlbumDetail", component: () => import("@/views/Albums/Detail.vue"), meta: { perm: PERM.LIBRARY_BROWSE } },
      { path: "artists", name: "Artists", component: () => import("@/views/Artists/index.vue"), meta: { perm: PERM.LIBRARY_BROWSE } },
      { path: "artists/:id", name: "ArtistDetail", component: () => import("@/views/Artists/Detail.vue"), meta: { perm: PERM.LIBRARY_BROWSE } },
      { path: "playlists", name: "Playlists", component: () => import("@/views/Playlists/index.vue"), meta: { perm: PERM.PLAYLIST_VIEW } },
      { path: "playlists/:id", name: "PlaylistDetail", component: () => import("@/views/Playlists/Detail.vue"), meta: { perm: PERM.PLAYLIST_VIEW } },
      { path: "favorites", name: "Favorites", component: () => import("@/views/Favorites/index.vue"), meta: { perm: PERM.FAVORITES_MANAGE } },
      { path: "groups", name: "Groups", component: () => import("@/views/Groups/index.vue"), meta: { perms: [PERM.RENDERER_MANAGE, PERM.RENDERER_USE] } },
      { path: "flows", name: "Flows", component: () => import("@/views/Flows/index.vue"), meta: { perm: PERM.FLOW_MANAGE } },
      { path: "flows/:id", name: "FlowEditor", component: () => import("@/views/Flows/Editor.vue"), meta: { perm: PERM.FLOW_MANAGE } },
      { path: "history", name: "History", component: () => import("@/views/History/index.vue"), meta: { perm: PERM.HISTORY_MANAGE } },
      // 学习模块(P1 Web):学习源目录浏览 / 学习歌单。音乐面不可见,权限独立。
      { path: "study", name: "Study", component: () => import("@/views/Study/index.vue"), meta: { perm: PERM.STUDY_BROWSE } },
      { path: "study/playlists/:id", name: "StudyPlaylistDetail", component: () => import("@/views/Study/PlaylistDetail.vue"), meta: { perm: PERM.STUDY_BROWSE } },
      // HAOS 内置智能家居控制台(需 haos.use;编辑仪表板另需 haos.manage)。
      { path: "haos", name: "Haos", component: () => import("@/views/Haos/index.vue"), meta: { perm: PERM.HAOS_USE } },
      // 「音频」：② 响度归一化 + 滤镜链开关（均 admin 可见）+ ③ 设备音色（renderer.use）。
      { path: "audio", name: "Audio", component: () => import("@/views/Audio/index.vue"), meta: { perm: PERM.RENDERER_USE } },
      { path: "settings", name: "Settings", component: () => import("@/views/Settings/index.vue") },
      {
        path: "admin",
        children: [
          { path: "plugins", name: "AdminPlugins", component: () => import("@/views/admin/Plugins/index.vue"), meta: { requiresAdmin: true } },
          { path: "sources", name: "AdminSources", component: () => import("@/views/admin/Sources/index.vue"), meta: { requiresAdmin: true } },
          { path: "fetch", name: "AdminFetch", component: () => import("@/views/admin/Fetch/index.vue"), meta: { requiresAdmin: true } },
          { path: "notify", name: "AdminNotify", component: () => import("@/views/admin/Notify/index.vue"), meta: { requiresAdmin: true } },
          { path: "users", name: "AdminUsers", component: () => import("@/views/admin/Users/index.vue"), meta: { requiresAdmin: true } },
          { path: "wish", name: "AdminWish", component: () => import("@/views/admin/Wish/index.vue"), meta: { requiresAdmin: true } },
        ],
      },
    ],
  },
];

const router = createRouter({
  history: createWebHistory(),
  routes,
});

router.beforeEach((to, _from, next) => {
  const authStore = useAuthStore();
  if (to.meta.requiresAuth !== false && !authStore.isLoggedIn) {
    next("/login");
  } else if (to.meta.requiresAdmin && !authStore.isAdmin) {
    next("/");
  } else if (to.meta.perm && !authStore.hasPerm(to.meta.perm as string)) {
    next("/");
  } else if (to.meta.perms && !(to.meta.perms as string[]).some(p => authStore.hasPerm(p))) {
    next("/");
  } else {
    next();
  }
});

export default router;

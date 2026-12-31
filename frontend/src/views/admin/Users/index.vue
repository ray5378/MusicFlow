<template>
  <div class="admin-users">
    <div class="page-header">
      <h2>{{ t('admin.users.title') }}</h2>
      <el-button type="primary" @click="showAddDialog = true">{{ t('admin.users.addUser') }}</el-button>
    </div>
    <div class="user-grid" v-if="users.length > 0">
      <el-card v-for="user in users" :key="user.id" class="user-card">
        <div class="user-header">
          <div class="user-info">
            <h3>{{ user.username }}</h3>
            <div class="tags">
              <el-tag :type="user.isAdmin ? 'danger' : undefined" size="small">{{ user.isAdmin ? t('admin.users.admin') : t('admin.users.normal') }}</el-tag>
              <el-tag :type="user.isActive ? 'success' : 'info'" size="small">{{ user.isActive ? t('admin.users.active') : t('admin.users.inactive') }}</el-tag>
            </div>
          </div>
        </div>
        <div class="user-actions">
          <el-button size="small" type="primary" plain @click="openAccessDialog(user)">{{ t('admin.users.permission') }}</el-button>
          <el-button size="small" @click="showUsernameDialog(user)">{{ t('admin.users.editUsername') }}</el-button>
          <el-button size="small" @click="showPasswordDialog(user)">{{ t('admin.users.editPassword') }}</el-button>
          <el-button size="small" type="danger" plain :disabled="user.id === authStore.userId" @click="deleteUser(user)">{{ t('admin.users.deleteUser') }}</el-button>
        </div>
      </el-card>
    </div>
    <EmptyState v-else icon="user" :title="t('admin.users.emptyTitle')" :description="t('admin.users.emptyDesc')">
      <template #action>
        <el-button type="primary" @click="showAddDialog = true">{{ t('admin.users.addUser') }}</el-button>
      </template>
    </EmptyState>

    <el-dialog v-model="showAddDialog" :title="t('admin.users.addUser')" width="400px" :append-to-body="true">
      <el-form label-width="80px">
        <el-form-item :label="t('common.username')"><el-input v-model="newUser.username" /></el-form-item>
        <el-form-item :label="t('common.password')"><el-input v-model="newUser.password" type="password" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showAddDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" @click="addUser">{{ t('admin.users.create') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="showPwdDialog" :title="t('admin.users.editPassword')" width="400px" :append-to-body="true">
      <el-form label-width="90px">
        <!-- 自助改密(管理员改自己密码)必须校验原密码(2027-01-01 安全加固 M5) -->
        <el-form-item v-if="pwdForm.userId === authStore.userId" :label="t('admin.users.oldPassword')">
          <el-input v-model="pwdForm.oldPassword" type="password" show-password />
        </el-form-item>
        <el-form-item :label="t('admin.users.newPassword')"><el-input v-model="pwdForm.newPassword" type="password" show-password /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showPwdDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" @click="changePassword">{{ t('common.confirm') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="showNameDialog" :title="t('admin.users.editUsername')" width="400px" :append-to-body="true">
      <el-form label-width="80px">
        <el-form-item :label="t('admin.users.newUsername')"><el-input v-model="nameForm.username" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showNameDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" @click="changeUsername">{{ t('common.confirm') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="showAccessDialog" :title="`${t('admin.users.permissionTitle')} — ${accessForm.username}`" width="720px" :append-to-body="true" class="access-dialog">
      <div v-loading="accessForm.loading" class="access-body">
        <el-alert v-if="accessForm.isAdmin" type="info" :closable="false" show-icon>
          {{ t('admin.users.adminNotice') }}
        </el-alert>
        <template v-else>
          <div class="access-section-title">{{ t('admin.users.funcPermissions') }}</div>
          <div v-for="cat in accessCategories" :key="cat" class="access-cat">
            <div class="access-cat-name">{{ t(ACCESS_CATEGORY_LABEL_KEYS[cat] || cat) }}</div>
            <div class="access-perm-grid">
              <div v-for="p in accessForm.catalog.filter(x => x.category === cat)" :key="p.key" class="access-perm-item">
                <el-checkbox v-model="accessForm.permissions[p.key]">
                  <span class="perm-label">{{ p.label }}</span>
                  <el-tag :type="p.defaultGranted ? 'success' : 'info'" size="small" effect="plain" class="perm-default-tag">
                    {{ p.defaultGranted ? t('admin.users.defaultOn') : t('admin.users.defaultOff') }}
                  </el-tag>
                </el-checkbox>
                <div class="perm-desc">{{ p.desc }}</div>
              </div>
            </div>
          </div>
          <el-divider />
          <div class="access-section-title">{{ t('admin.users.playerAuth') }}</div>
          <el-alert v-if="!accessForm.permissions['renderer.use']" type="warning" :closable="false" show-icon class="renderer-hint">
            {{ t('admin.users.rendererHint') }}
          </el-alert>
          <div v-if="accessForm.renderers.length === 0" class="no-renderers">
            {{ t('admin.users.noRenderers') }}
          </div>
          <div v-else class="access-renderer-grid">
            <el-checkbox
              v-for="r in accessForm.renderers"
              :key="r.deviceKey"
              :model-value="rendererChecked(r.deviceKey)"
              :disabled="!!r.disabled"
              @change="(v: any) => toggleRenderer(r.deviceKey, !!v)"
            >
              <el-tag :type="r.kind === 'group' ? 'warning' : 'primary'" size="small" effect="plain" class="renderer-kind-tag">
                {{ t(peerTargetMeta(r).labelKey) }}
              </el-tag>
              <span class="renderer-name">{{ r.name }}</span>
              <span v-if="r.kind === 'group' && r.memberCount" class="renderer-meta">{{ t('admin.users.memberCount', { count: r.memberCount }) }}</span>
            </el-checkbox>
          </div>
        </template>
      </div>
      <template #footer>
        <el-button @click="showAccessDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="accessForm.saving" :disabled="accessForm.isAdmin" @click="saveAccess">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import EmptyState from "@/components/EmptyState.vue";
import api from "@/api";
import { useAuthStore } from "@/stores/auth";
import { ACCESS_CATEGORIES, ACCESS_CATEGORY_LABEL_KEYS } from "@/config/accessCategories";
import { peerTargetMeta } from "@/utils/playerTargetMeta";

const { t } = useI18n();
const authStore = useAuthStore();
const users = ref<any[]>([]);
const showAddDialog = ref(false);
const showPwdDialog = ref(false);
const showNameDialog = ref(false);
const newUser = reactive({ username: "", password: "" });
const pwdForm = reactive({ userId: "", oldPassword: "", newPassword: "" });
const nameForm = reactive({ userId: "", username: "" });

// 细粒度权限(功能权限 + 播放器授权);分类值来自后端("曲库/歌单/..." 数据契约),配置见 src/config/accessCategories.ts
const showAccessDialog = ref(false);
const accessCategories = ACCESS_CATEGORIES;
const accessForm = reactive<{
  userId: string;
  username: string;
  isAdmin: boolean;
  loading: boolean;
  saving: boolean;
  catalog: { key: string; label: string; category: string; desc: string; defaultGranted: boolean }[];
  permissions: Record<string, boolean>;
  rendererGrants: string[];
  renderers: { kind: string; deviceKey: string; name: string; disabled?: boolean; memberCount?: number }[];
}>({
  userId: "",
  username: "",
  isAdmin: false,
  loading: false,
  saving: false,
  catalog: [],
  permissions: {},
  rendererGrants: [],
  renderers: [],
});

async function openAccessDialog(user: any) {
  accessForm.userId = user.id;
  accessForm.username = user.username;
  accessForm.isAdmin = !!user.isAdmin;
  accessForm.permissions = {};
  accessForm.rendererGrants = [];
  accessForm.renderers = [];
  showAccessDialog.value = true;
  accessForm.loading = true;
  try {
    const [accessRes, rendererRes] = await Promise.all([
      api.get(`/rest/api/v1/users/${user.id}/access`),
      api.get("/rest/api/v1/access/renderers"),
    ]);
    accessForm.catalog = accessRes.data.catalog || [];
    accessForm.permissions = { ...(accessRes.data.permissions || {}) };
    accessForm.rendererGrants = accessRes.data.rendererGrants || [];
    accessForm.renderers = rendererRes.data.renderers || [];
  } catch {
    ElMessage.error(t("admin.users.loadAccessFailed"));
  } finally {
    accessForm.loading = false;
  }
}

function rendererChecked(deviceKey: string): boolean {
  return accessForm.rendererGrants.includes(deviceKey);
}

function toggleRenderer(deviceKey: string, on: boolean) {
  const idx = accessForm.rendererGrants.indexOf(deviceKey);
  if (on && idx === -1) accessForm.rendererGrants.push(deviceKey);
  if (!on && idx >= 0) accessForm.rendererGrants.splice(idx, 1);
}

async function saveAccess() {
  accessForm.saving = true;
  try {
    await api.put(`/rest/api/v1/users/${accessForm.userId}/access`, {
      permissions: accessForm.permissions,
      renderers: accessForm.rendererGrants,
    });
    ElMessage.success(t("admin.users.permissionSaved"));
    showAccessDialog.value = false;
  } catch {
    ElMessage.error(t("common.saveFailed"));
  } finally {
    accessForm.saving = false;
  }
}

async function loadUsers() { try { users.value = (await api.get("/rest/api/v1/users")).data; } catch { users.value = []; } }

async function addUser() {
  if (!newUser.username || !newUser.password) { ElMessage.warning(t("admin.users.fillRequired")); return; }
  await api.post("/rest/api/v1/users", newUser);
  showAddDialog.value = false;
  newUser.username = "";
  newUser.password = "";
  ElMessage.success(t("admin.users.createSuccess"));
  loadUsers();
}

function showPasswordDialog(user: any) { pwdForm.userId = user.id; pwdForm.oldPassword = ""; pwdForm.newPassword = ""; showPwdDialog.value = true; }
async function changePassword() {
  if (!pwdForm.newPassword) { ElMessage.warning(t("admin.users.enterNewPassword")); return; }
  const isSelf = pwdForm.userId === authStore.userId;
  if (isSelf && !pwdForm.oldPassword) { ElMessage.warning(t("admin.users.enterOldPassword")); return; }
  try {
    const payload: Record<string, string> = { newPassword: pwdForm.newPassword };
    if (isSelf) payload.oldPassword = pwdForm.oldPassword;
    await api.put(`/rest/api/v1/users/${pwdForm.userId}/password`, payload);
    showPwdDialog.value = false;
    ElMessage.success(t("admin.users.passwordChanged"));
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t("common.saveFailed"));
  }
}

function showUsernameDialog(user: any) { nameForm.userId = user.id; nameForm.username = user.username; showNameDialog.value = true; }
async function changeUsername() {
  if (!nameForm.username?.trim()) { ElMessage.warning(t("admin.users.enterNewUsername")); return; }
  const res = await api.put(`/rest/api/v1/users/${nameForm.userId}/username`, { username: nameForm.username.trim() });
  showNameDialog.value = false;
  if (nameForm.userId === authStore.userId) authStore.setUsername(res.data.username);
  ElMessage.success(t("admin.users.usernameChanged"));
  loadUsers();
}

async function deleteUser(user: any) {
  try {
    await ElMessageBox.confirm(t("admin.users.deleteUserConfirm", { username: user.username }), t("admin.users.deleteUser"), { type: "warning" });
  } catch { return; }
  await api.delete(`/rest/api/v1/users/${user.id}`);
  ElMessage.success(t("common.deleted"));
  loadUsers();
}

onMounted(loadUsers);
</script>

<style lang="scss" scoped>
.admin-users { padding: 24px 32px 130px; max-width: 1200px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; flex-wrap: wrap; gap: 12px; h2 { font-size: 28px; font-weight: 700; margin: 0; } }
.user-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
.user-card {
  background: var(--mf-fill-1) !important;
  border: 1px solid var(--mf-border-1) !important;
  border-radius: var(--fnos-radius-lg) !important;
  color: var(--fnos-text-primary-dim);
  .user-header { display: flex; justify-content: space-between;
    .user-info { h3 { margin: 0 0 10px; color: var(--fnos-text-primary); font-size: 16px; } .tags { display: flex; gap: 6px; flex-wrap: wrap; } }
  }
  .user-actions { margin-top: 16px; display: flex; gap: 8px; flex-wrap: wrap; }
}
.access-dialog {
  .access-body { min-height: 120px; max-height: 60vh; overflow-y: auto; padding-right: 4px; }
  .access-section-title { font-size: 15px; font-weight: 600; color: var(--fnos-text-primary); margin: 4px 0 12px; }
  .access-cat { margin-bottom: 16px;
    .access-cat-name { font-size: 13px; font-weight: 600; color: var(--fnos-text-secondary); margin-bottom: 8px; }
  }
  .access-perm-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px 16px; }
  .access-perm-item {
    padding: 8px 10px; border: 1px solid var(--mf-border-1); border-radius: 8px; background: var(--mf-fill-1);
    .el-checkbox { height: auto; margin-right: 0; white-space: normal; }
    .perm-label { font-size: 13px; }
    .perm-default-tag { margin-left: 6px; transform: scale(0.85); transform-origin: left center; }
    .perm-desc { font-size: 12px; color: var(--fnos-text-tertiary); line-height: 1.5; margin-top: 4px; padding-left: 24px; }
  }
  .renderer-hint { margin-bottom: 12px; }
  .no-renderers { padding: 16px; text-align: center; color: var(--fnos-text-tertiary); font-size: 13px; border: 1px dashed var(--mf-border-2); border-radius: 8px; }
  .access-renderer-grid { display: flex; flex-direction: column; gap: 8px; }
  .access-renderer-grid .el-checkbox { height: auto; margin-right: 0; white-space: normal; }
  .renderer-kind-tag { margin-right: 8px; transform: scale(0.9); transform-origin: left center; }
  .renderer-name { font-size: 13px; }
  .renderer-meta { font-size: 12px; color: var(--fnos-text-tertiary); }
}
@media (max-width: 768px) {
  .admin-users { padding: 20px 16px; }
  .page-header h2 { font-size: 24px; }
  .user-grid { grid-template-columns: 1fr; }
  .user-actions .el-button { margin-left: 0; }
}
</style>

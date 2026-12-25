<template>
  <div class="admin-wish">
    <div class="page-header">
      <h2>{{ t('admin.wish.title') }}</h2>
      <div class="header-actions">
        <el-input v-model="searchQuery" :placeholder="t('admin.wish.searchPlaceholder')" prefix-icon="Search" clearable style="width: 260px" @input="onSearchInput" @clear="onSearchClear" />
      </div>
    </div>
    <template v-if="wishes.length > 0">
      <el-table v-if="!isMobile" :data="wishes" stripe v-loading="loading">
        <el-table-column type="index" width="60" label="#" :index="indexMethod" />
        <el-table-column prop="songTitle" :label="t('admin.wish.song')" min-width="200" />
        <el-table-column prop="artist" :label="t('admin.wish.artist')" width="150" />
        <el-table-column prop="album" :label="t('admin.wish.album')" width="150" />
        <el-table-column prop="notes" :label="t('admin.wish.source')" width="180" show-overflow-tooltip />
        <el-table-column :label="t('admin.wish.status')" width="100">
          <template #default="{ row }">
            <el-tag :type="row.status === 'fulfilled' ? 'success' : row.status === 'pending' ? 'warning' : 'info'" size="small">
              {{ row.status === 'fulfilled' ? t('admin.wish.fulfilled') : row.status === 'pending' ? t('admin.wish.pending') : row.status }}
            </el-tag>
          </template>
        </el-table-column>
      </el-table>
      <!-- 移动端卡片列表 -->
      <div v-else class="wish-cards">
        <div v-for="(row, i) in wishes" :key="row.id ?? i" class="wish-card">
          <div class="wc-index">{{ indexMethod(i) }}</div>
          <div class="wc-main">
            <div class="m-title">{{ row.songTitle }}</div>
            <div class="m-sub">{{ row.artist }} · {{ row.album }}</div>
            <div class="m-sub">{{ row.notes }}</div>
          </div>
          <el-tag :type="row.status === 'fulfilled' ? 'success' : row.status === 'pending' ? 'warning' : 'info'" size="small">
            {{ row.status === 'fulfilled' ? t('admin.wish.fulfilled') : row.status === 'pending' ? t('admin.wish.pending') : row.status }}
          </el-tag>
        </div>
      </div>
    </template>
    <EmptyState v-else icon="box" :title="t('admin.wish.emptyTitle')" :description="t('admin.wish.emptyDesc')" compact />
    <div class="pagination-bar">
      <el-pagination
        layout="total, sizes, prev, pager, next, jumper"
        :total="total"
        :page-size="pageSize"
        :page-sizes="[15, 20, 50, 100]"
        :current-page="currentPage"
        background
        @current-change="onPageChange"
        @size-change="onSizeChange"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import EmptyState from "@/components/EmptyState.vue";
import api from "@/api";
import { useIsMobile } from "@/composables/useIsMobile";

const { t } = useI18n();
const wishes = ref<any[]>([]);
const loading = ref(false);
const currentPage = ref(1);
const total = ref(0);
const pageSize = ref(parseInt(localStorage.getItem("wishPageSize") || "20"));
if (![15, 20, 50, 100].includes(pageSize.value)) pageSize.value = 20;
const searchQuery = ref("");

// 移动端(≤768)把 el-table 切换为卡片列表,避免横向滚动(见 frontend-responsive CI 守卫)。
const isMobile = useIsMobile();

let searchTimer: ReturnType<typeof setTimeout> | null = null;

function indexMethod(index: number) { return (currentPage.value - 1) * pageSize.value + index + 1; }

async function loadWishes() {
  loading.value = true;
  try {
    const res = await api.get("/rest/api/v1/wish", {
      params: { page: currentPage.value, pageSize: pageSize.value, query: searchQuery.value },
    });
    wishes.value = res.data.items || [];
    total.value = res.data.total || 0;
  }
  catch { wishes.value = []; total.value = 0; }
  finally { loading.value = false; }
}

function onPageChange(page: number) { currentPage.value = page; loadWishes(); }

function onSizeChange(size: number) {
  pageSize.value = size;
  localStorage.setItem("wishPageSize", String(size));
  currentPage.value = 1;
  loadWishes();
}

function onSearchInput() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { currentPage.value = 1; loadWishes(); }, 300);
}

function onSearchClear() { currentPage.value = 1; loadWishes(); }

onMounted(loadWishes);
</script>

<style lang="scss" scoped>
.admin-wish { padding: 24px 32px 130px; max-width: 1400px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; flex-wrap: wrap; gap: 12px; h2 { font-size: 28px; font-weight: 700; margin: 0; } .header-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; } }
.pagination-bar { margin-top: 20px; display: flex; justify-content: center; }
/* 移动端卡片列表(替代 el-table) */
.wish-cards { display: flex; flex-direction: column; gap: 10px; margin-top: 4px; }
.wish-card {
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--mf-fill-1);
  border: 1px solid var(--mf-border-2);
  border-radius: var(--fnos-radius-lg);
  padding: 10px 12px;
}
.wc-index { flex: 0 0 22px; text-align: center; font-size: 12px; color: var(--fnos-text-tertiary); }
.wc-main { flex: 1; min-width: 0; }
@media (max-width: 768px) {
  .admin-wish { padding: 20px 16px; }
  .page-header h2 { font-size: 24px; }
  .header-actions .el-input { width: 100% !important; }
  .header-actions { width: 100%; }
}
</style>
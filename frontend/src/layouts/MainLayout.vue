<template>
  <div class="main-layout" :class="pageTheme">
    <!-- 全屏统一底层（标题栏/侧栏所在的收敛端：所有页面同一主体色调） -->
    <div class="app-bg" aria-hidden="true"></div>
    <!-- 内容区极光层：覆盖整个布局（含侧栏列与底部），向上渗透收敛、底部铺满，消除侧栏四周露黑 -->
    <div class="content-aurora" :class="pageTheme" aria-hidden="true"></div>
    <!-- ===== Mobile top bar ===== -->
    <header class="mobile-header" v-if="isMobile" :class="{ 'mc-hidden': playerStore.playModeVisible }">
      <button type="button" class="mobile-hamburger" :aria-label="t('layout.menu')" @click="mobileNavOpen = !mobileNavOpen">
        <MfIcon name="Menu" :size="22"  />
      </button>
      <img src="/favicon.png" loading="lazy" decoding="async" alt="MusicFlow" class="mobile-brand-logo" @click="mobileNavOpen = false" />
      <span class="mobile-brand" @click="mobileNavOpen = false">MusicFlow</span>
    </header>

    <!-- ===== Mobile drawer overlay ===== -->
    <transition name="fade">
      <div class="sidebar-overlay" v-if="isMobile && mobileNavOpen" @click="mobileNavOpen = false"></div>
    </transition>

    <transition name="fade">
    <aside v-if="!isMobile || mobileNavOpen" class="sidebar" :class="{ collapsed: sidebarCollapsed, mobile: isMobile, 'mobile-open': isMobile && mobileNavOpen }">
      <div class="logo" @click="onLogoClick">
        <img src="/favicon.png" loading="lazy" decoding="async" alt="MusicFlow" class="logo-img" />
        <span v-if="!sidebarCollapsed || isMobile" class="logo-text">MusicFlow</span>
      </div>
      <el-menu :default-active="activeMenu" :collapse="!isMobile && sidebarCollapsed" router class="sidebar-menu" @select="closeMobileNav">
        <el-menu-item index="/"><MfIcon name="Home" /><template #title>{{ t('layout.home') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.PLAYLIST_VIEW)" index="/playlists" @mouseenter="prefetchRoute('/playlists')"><MfIcon name="List" /><template #title>{{ t('layout.playlists') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.LIBRARY_BROWSE)" index="/songs" @mouseenter="prefetchRoute('/songs')"><MfIcon name="Headphones" /><template #title>{{ t('layout.music') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.LIBRARY_BROWSE)" index="/artists" @mouseenter="prefetchRoute('/artists')"><MfIcon name="User" /><template #title>{{ t('layout.artists') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.LIBRARY_BROWSE)" index="/albums" @mouseenter="prefetchRoute('/albums')"><MfIcon name="Disc3" /><template #title>{{ t('layout.albums') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.FAVORITES_MANAGE)" index="/favorites" @mouseenter="prefetchRoute('/favorites')"><MfIcon name="Heart" :filled="true" :size="16" /><template #title>{{ t('layout.favorites') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.LIBRARY_BROWSE)" index="/genres" @mouseenter="prefetchRoute('/genres')"><MfIcon name="Library" /><template #title>{{ t('layout.genres') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.isAdmin || authStore.hasPerm(PERM.RENDERER_MANAGE) || authStore.hasPerm(PERM.RENDERER_USE)" index="/groups" @mouseenter="prefetchRoute('/groups')"><MfIcon name="Speaker" /><template #title>{{ t('layout.players') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.isAdmin || authStore.hasPerm(PERM.FLOW_MANAGE)" index="/flows" @mouseenter="prefetchRoute('/flows')"><MfIcon name="Workflow" /><template #title>{{ t('layout.flows') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.HISTORY_MANAGE)" index="/history" @mouseenter="prefetchRoute('/history')"><MfIcon name="Clock" /><template #title>{{ t('layout.playHistory') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.STUDY_BROWSE)" index="/study" @mouseenter="prefetchRoute('/study')"><MfIcon name="BookOpen" /><template #title>{{ t('layout.study') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.hasPerm(PERM.RENDERER_USE)" index="/audio" @mouseenter="prefetchRoute('/audio')"><MfIcon name="SlidersHorizontal" /><template #title>{{ t('layout.audio') }}</template></el-menu-item>
        <el-divider v-if="authStore.isAdmin" />
        <el-menu-item v-if="authStore.isAdmin" index="/admin/plugins" @mouseenter="prefetchRoute('/admin/plugins')"><MfIcon name="Cable" /><template #title>{{ t('layout.pluginManage') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.isAdmin" index="/admin/sources" @mouseenter="prefetchRoute('/admin/sources')"><MfIcon name="FolderOpen" /><template #title>{{ t('layout.mediaSources') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.isAdmin" index="/admin/fetch" @mouseenter="prefetchRoute('/admin/fetch')"><MfIcon name="Download" /><template #title>{{ t('layout.fetchManage') }}</template></el-menu-item>
        <el-menu-item v-if="authStore.isAdmin" index="/admin/users" @mouseenter="prefetchRoute('/admin/users')"><MfIcon name="User" /><template #title>{{ t('layout.userManage') }}</template></el-menu-item>
        <el-menu-item index="/settings" @mouseenter="prefetchRoute('/settings')"><MfIcon name="Settings" /><template #title>{{ t('layout.systemSettings') }}</template></el-menu-item>
      </el-menu>
      <div class="sidebar-footer">
        <el-dropdown @command="handleCommand">
          <span class="user-info"><MfIcon name="User" /><span v-if="!sidebarCollapsed || isMobile">{{ authStore.username }}</span></span>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="logout">{{ t('layout.logout') }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
    </aside>
    </transition>

    <!-- ===== Mobile "播放控制" drawer: same chrome as the nav sidebar ===== -->
    <transition name="fade">
      <div class="sidebar-overlay" v-if="isMobile && controlsDrawerOpen" @click="controlsDrawerOpen = false"></div>
    </transition>
    <transition name="fade">
    <aside v-if="isMobile && controlsDrawerOpen" class="sidebar mobile" :class="{ 'mobile-open': isMobile && controlsDrawerOpen }">
      <div class="logo controls-logo">
        <span class="logo-text">{{ t('layout.playControls') }}</span>
      </div>
      <div class="controls-scroll">
        <!-- 流转播放 -->
        <div class="csec">
          <div class="ctitle">{{ t('layout.transferPlayback') }}</div>
          <div class="controls-peer-list">
            <div
              v-for="p in playerStore.peersForSwitcher"
              :key="p.peerId"
              class="controls-peer-item"
              :class="{ active: p.peerId === playerStore.currentPeerId, unavailable: !p.available, managing: groupManageId === p.peerId }"
              @click="isGroupPeer(p) ? toggleGroupManage(p) : onControlsSwitchPeer(p.peerId)"
            >
              <MfIcon name="Speaker" class="controls-peer-icon" />
              <div class="controls-peer-info">
                <div class="controls-peer-name">
                  {{ playerStore.peerDisplayName(p) }}
                  <span class="peer-kind-tag" :class="{ 'peer-self-tag': playerStore.isSelfPeer(p) }">{{ peerKindLabel(p) }}</span>
                  <span v-if="!p.available" class="controls-peer-offline">{{ t('layout.offline') }}</span>
                </div>
                <div class="controls-peer-meta">
                  <span v-if="isGroupPeer(p) && groupManageId === p.peerId">{{ t('layout.groupManaging', { name: playerStore.peerDisplayName(p) }) }}</span>
                  <span v-else-if="isGroupPeer(p) && (p.memberCount ?? 0) === 0">{{ t('layout.groupEmpty') }}</span>
                  <span v-else-if="isGroupPeer(p)">{{ t('layout.groupMembersOnline', { online: p.onlineCount ?? 0, total: p.memberCount ?? 0 }) }}</span>
                  <span v-else-if="p.queue && (p.queue.total ?? (p.queue.items?.length ?? 0)) > 0">
                    {{ p.queue.total ?? p.queue.items?.length }} {{ t('layout.tracksUnit') }}
                    <span v-if="p.queue.isActive">
                      · {{ t('layout.playing') }}
                      <span v-if="peerPlayingTitle(p)" class="controls-playing-title">· {{ peerPlayingTitle(p) }}</span>
                    </span>
                  </span>
                  <span v-else>{{ t('layout.idle') }}</span>
                </div>
              </div>
              <span
                v-if="groupManageId && groupCheckable(p)"
                class="controls-peer-gcheck"
                :class="{ on: inSelectedGroup(p) }"
                :title="inSelectedGroup(p) ? t('layout.groupLeave') : t('layout.groupJoin')"
                @click.stop="toggleGroupMember(p)"
              >✓</span>
              <MfIcon name="Check" v-if="p.peerId === playerStore.currentPeerId && !(groupManageId && groupCheckable(p))" class="controls-peer-check" />
            </div>
            <div v-if="playerStore.peers.length === 0" class="controls-peer-empty">{{ t('layout.noPeerAvailable') }}</div>
          </div>
          <div class="controls-scan">
            <el-button size="small" :loading="dlnaScanning" @click="scanDlnaDevices">
              <MfIcon name="RefreshCw" />{{ t('layout.rescanPlayer') }}
            </el-button>
          </div>
        </div>

        <!-- 播放进度 -->
        <div class="csec">
          <div class="cprogress">
            <span class="ctime">{{ formatTime(playerStore.currentTime) }}</span>
            <el-slider :model-value="playerStore.progress" @input="(v: number | number[]) => playerStore.seekPercent(Array.isArray(v) ? v[0] : v)" :show-tooltip="false" class="cslider" :disabled="!playerStore.canSeekRemote" />
            <span class="ctime">{{ formatTime(playerStore.duration) }}</span>
          </div>
        </div>

        <!-- 传输控制 -->
        <div class="csec cctrl">
          <el-tooltip :content="playModeTooltip" placement="top">
            <el-button circle size="small" @click="playerStore.cyclePlayMode" :type="playerStore.playMode !== 'order' ? 'primary' : ''">
              <MfIcon :name="playModeIconName" :size="16" />
            </el-button>
          </el-tooltip>
          <el-button circle @click="playerStore.prev" :disabled="!playerStore.canNextPrevRemote"><MfIcon name="SkipBack" :size="22" /></el-button>
          <el-button circle type="primary" class="cplay" @click="playerStore.togglePlay" :disabled="!playerStore.canPauseRemote && playerStore.isPlaying">
            <MfIcon :name="playerStore.isPlaying ? 'pause' : 'play'" :size="28" />
          </el-button>
          <el-button circle @click="playerStore.next" :disabled="!playerStore.canNextPrevRemote"><MfIcon name="SkipForward" :size="22" /></el-button>
        </div>

        <!-- 工具：添加到歌单、喜欢、音量 -->
        <div class="csec ctools">
          <el-tooltip :content="t('layout.addToPlaylist')" placement="top">
            <el-button circle size="small" @click="openAddToPlaylist"><MfIcon name="Plus" /></el-button>
          </el-tooltip>
          <el-tooltip :content="isCurrentFavorite ? t('layout.unlike') : t('layout.favoritesMusic')" placement="top">
            <el-button circle size="small" class="fav-btn" :class="{ active: isCurrentFavorite }" @click="toggleCurrentFavorite">
              <MfIcon name="Heart" :filled="isCurrentFavorite" :size="16" />
            </el-button>
          </el-tooltip>
          <div class="cvolume">
            <span class="cvol-label">{{ t('layout.volume') }}</span>
            <el-slider
              :model-value="playerStore.volume * 100"
              @input="(v: number | number[]) => playerStore.setVolume((Array.isArray(v) ? v[0] : v) / 100)"
              :format-tooltip="(v: number) => `${Math.round(v)}%`"
              class="cvol-slider"
              :disabled="!playerStore.canVolumeRemote"
            />
          </div>
        </div>
      </div>
    </aside>
    </transition>

    <main class="main-content">
      <!-- 可滚动内容 -->
      <div class="main-scroll">
        <router-view v-slot="{ Component, route }">
          <transition name="page" mode="out-in">
            <!-- keep-alive: 切走的页面保留在内存，返回时直接命中缓存、无需整页
                 重建/重新拉数据/重渲染大列表，消除应用内切页的卡顿与空白闪烁。
                 max=10 限制缓存实例数，避免长期浏览占用过多内存。 -->
            <keep-alive max="10">
              <component :is="Component" :key="route.path" />
            </keep-alive>
          </transition>
        </router-view>
      </div>
    </main>

    <!-- ===== Mobile player bar (compact) ===== -->
    <footer class="player-bar-mobile" v-if="isMobile" :class="{ 'mc-hidden': playerStore.playModeVisible }">
      <div class="mp-cover" @click="playerStore.togglePlayMode">
        <img v-if="coverUrl" :src="coverUrl" loading="eager" decoding="async" fetchpriority="high" />
        <div v-else class="mp-cover-ph"><MfIcon name="Headphones" :size="20"  /></div>
      </div>
      <div class="mp-info" @click="playerStore.togglePlayMode">
        <div class="mp-title">{{ playerStore.currentSong ? playerStore.currentSong.title : t('layout.notPlaying') }}</div>
        <div class="mp-artist">
          <span v-if="playerStore.currentLyricLine" class="mp-lyric">{{ playerStore.currentLyricLine }}</span>
          <span v-else>{{ playerStore.currentSong ? playerStore.currentSong.artist : t('layout.selectSongToPlay') }}</span>
        </div>
      </div>
      <div class="mp-controls">
        <button type="button" class="mp-btn" @click="playerStore.prev" :disabled="!playerStore.canNextPrevRemote"><MfIcon name="SkipBack" :size="18" /></button>
        <button type="button" class="mp-btn mp-play" :class="{ active: playerStore.isPlaying }" @click="playerStore.togglePlay" :disabled="!playerStore.canPauseRemote && playerStore.isPlaying">
          <MfIcon :name="playerStore.isPlaying ? 'pause' : 'play'" :size="24" />
        </button>
        <button type="button" class="mp-btn" @click="playerStore.next" :disabled="!playerStore.canNextPrevRemote"><MfIcon name="SkipForward" :size="18" /></button>
        <button type="button" class="mp-btn" :class="{ active: controlsDrawerOpen }" @click="controlsDrawerOpen = !controlsDrawerOpen" :title="t('layout.playControls')">
          <MfIcon name="Headphones" :size="18" />
        </button>
      </div>
    </footer>

    <!-- ===== Player bar (always visible) ===== -->
    <footer class="player-bar" v-if="!isMobile">
      <div class="player-left" v-if="playerStore.currentSong">
        <div class="np-main" @click="playerStore.togglePlayMode">
          <img v-if="coverUrl" :src="coverUrl" class="player-cover" loading="eager" decoding="async" fetchpriority="high" />
          <div v-else class="player-cover-placeholder"><MfIcon name="Headphones" :size="24"  /></div>
          <div class="player-song-info">
            <div class="player-title">{{ playerStore.currentSong.title }}</div>
            <div class="player-artist">
              <span v-if="playerStore.currentLyricLine" class="player-lyric">{{ playerStore.currentLyricLine }}</span>
              <span v-else>{{ playerStore.currentSong.artist }}</span>
            </div>
          </div>
        </div>
        <div class="np-progress-thin" :title="t('layout.dragToSeek')">
          <div class="np-progress-line">
            <div class="np-progress-fill" :style="{ width: playerStore.progress + '%' }"></div>
          </div>
        </div>
        <div class="np-progress-panel">
          <span class="np-time">{{ formatTime(playerStore.currentTime) }}</span>
          <el-slider :model-value="playerStore.progress" @input="(v: number | number[]) => playerStore.seekPercent(Array.isArray(v) ? v[0] : v)" :show-tooltip="false" class="np-slider" :disabled="!playerStore.canSeekRemote" />
          <span class="np-time">{{ formatTime(playerStore.duration) }}</span>
        </div>
      </div>
      <div class="player-left" v-else>
        <div class="np-main">
          <div class="player-cover-placeholder"><MfIcon name="Headphones" :size="24"  /></div>
          <div class="player-song-info">
            <div class="player-title player-title-empty">{{ t('layout.notPlaying') }}</div>
            <div class="player-artist">{{ t('layout.selectSongToPlay') }}</div>
          </div>
        </div>
      </div>
      <div class="player-center">
        <div class="player-controls">
          <el-tooltip :content="playModeTooltip" placement="top">
              <el-button circle size="small" @click="playerStore.cyclePlayMode" :type="playerStore.playMode !== 'order' ? 'primary' : ''" class="ctrl-btn">
              <MfIcon :name="playModeIconName" :size="16" />
            </el-button>
          </el-tooltip>
          <el-tooltip :content="t('layout.prevTrack')" placement="top">
            <el-button circle @click="playerStore.prev" class="ctrl-btn" :disabled="!playerStore.canNextPrevRemote"><MfIcon name="SkipBack" :size="20" /></el-button>
          </el-tooltip>
          <!-- 学习音频:复用同一个播放条,只在播放学习内容时多出 ±15 秒 -->
          <el-tooltip v-if="playerStore.isStudyPlaying" :content="t('study.back15')" placement="top">
            <el-button circle size="small" class="ctrl-btn" @click="playerStore.skipBy(-15)"><MfIcon name="RotateCcw" :size="16" /></el-button>
          </el-tooltip>
          <el-tooltip :content="playerStore.isPlaying ? t('layout.pause') : t('layout.play')" placement="top">
            <el-button circle @click="playerStore.togglePlay" type="primary" class="ctrl-btn play-btn" :disabled="!playerStore.canPauseRemote && playerStore.isPlaying">
              <MfIcon :name="playerStore.isPlaying ? 'pause' : 'play'" :size="26" />
            </el-button>
          </el-tooltip>
          <el-tooltip v-if="playerStore.isStudyPlaying" :content="t('study.forward15')" placement="top">
            <el-button circle size="small" class="ctrl-btn" @click="playerStore.skipBy(15)"><MfIcon name="RotateCcw" :size="16" class="flip-x" /></el-button>
          </el-tooltip>
          <el-tooltip :content="t('layout.nextTrack')" placement="top">
            <el-button circle @click="playerStore.next" class="ctrl-btn" :disabled="!playerStore.canNextPrevRemote"><MfIcon name="SkipForward" :size="20" /></el-button>
          </el-tooltip>
          <!-- 倍速:音乐与学习音频统一生效,常驻在播放控件最右侧 -->
          <el-select
            v-if="playerStore.canSetPlaybackRate"
            :model-value="playerStore.uiPlaybackRate"
            size="small"
            class="study-rate"
            @change="onPlaybackRate"
          >
            <el-option v-for="r in studyRates" :key="r" :label="`${r}x`" :value="r" />
          </el-select>
        </div>
      </div>
      <div class="player-right">
        <!-- Player switcher: opens a popup above the button listing all peers
             (local + DLNA + groups). Clicking a peer rebinds the player bar
             + queue panel to it and starts controlling that player. For a
             DLNA device this effectively casts to it. The popup also hosts
             the manual "重新扫描播放器" action. -->
        <el-popover
          placement="top-start"
          :width="280"
          trigger="click"
          v-model:visible="peerSwitcherVisible"
          popper-class="peer-switcher-popover"
        >
<template #reference>
              <el-button class="peer-switch-btn" size="small" :data-tip="t('layout.transferPlaybackBtn')">
                <MfIcon name="Speaker" class="peer-switch-icon"  />
                <span class="peer-switch-label">{{ playerStore.currentPeerName }}</span>
              </el-button>
            </template>
          <div class="peer-switcher">
            <div class="peer-switcher-title">{{ t('layout.transferPlayback') }}</div>
            <div class="peer-switcher-list">
              <div
                v-for="p in playerStore.peersForSwitcher"
                :key="p.peerId"
                class="peer-switcher-item"
                :class="{ active: p.peerId === playerStore.currentPeerId, unavailable: !p.available, managing: groupManageId === p.peerId }"
                @click="isGroupPeer(p) ? toggleGroupManage(p) : onSwitchPeer(p.peerId)"
              >
                <MfIcon name="Speaker" class="psi-icon" />
                <div class="psi-info">
                  <div class="psi-name">
                    {{ playerStore.peerDisplayName(p) }}
                    <span class="peer-kind-tag" :class="{ 'peer-self-tag': playerStore.isSelfPeer(p) }">{{ peerKindLabel(p) }}</span>
                    <span v-if="!p.available" class="psi-offline">{{ t('layout.offline') }}</span>
                  </div>
                  <div class="psi-meta">
                    <span v-if="isGroupPeer(p) && groupManageId === p.peerId">{{ t('layout.groupManaging', { name: playerStore.peerDisplayName(p) }) }}</span>
                    <span v-else-if="isGroupPeer(p) && (p.memberCount ?? 0) === 0">{{ t('layout.groupEmpty') }}</span>
                    <span v-else-if="isGroupPeer(p)">{{ t('layout.groupMembersOnline', { online: p.onlineCount ?? 0, total: p.memberCount ?? 0 }) }}</span>
                    <span v-else-if="p.queue && (p.queue.total ?? (p.queue.items?.length ?? 0)) > 0">
                      {{ p.queue.total ?? p.queue.items?.length }} {{ t('layout.tracksUnit') }}
                      <span v-if="p.queue.isActive">
                        · {{ t('layout.playing') }}
                        <span v-if="peerPlayingTitle(p)" class="psi-playing-title">· {{ peerPlayingTitle(p) }}</span>
                      </span>
                    </span>
                    <span v-else>{{ t('layout.idle') }}</span>
                  </div>
                </div>
                <span
                  v-if="groupManageId && groupCheckable(p)"
                  class="psi-gcheck"
                  :class="{ on: inSelectedGroup(p) }"
                  :title="inSelectedGroup(p) ? t('layout.groupLeave') : t('layout.groupJoin')"
                  @click.stop="toggleGroupMember(p)"
                >✓</span>
                <MfIcon name="Check" v-if="p.peerId === playerStore.currentPeerId && !(groupManageId && groupCheckable(p))" class="psi-check"  />
              </div>
              <div v-if="playerStore.peers.length === 0" class="peer-switcher-empty">{{ t('layout.noPeerAvailable') }}</div>
            </div>
            <div class="peer-switcher-scan">
              <el-button size="small" :loading="dlnaScanning" @click="scanDlnaDevices">
                <MfIcon name="RefreshCw" />{{ t('layout.rescanPlayer') }}
              </el-button>
            </div>
            <div class="peer-switcher-tip">{{ t('layout.transferPlaybackTip') }}</div>
          </div>
        </el-popover>
        <!-- 添加到歌单 -->
        <el-tooltip :content="t('layout.addToPlaylist')" placement="top">
          <el-button circle size="small" @click="openAddToPlaylist"><MfIcon name="Plus" /></el-button>
        </el-tooltip>
        <!-- 我喜欢的音乐 -->
        <el-tooltip :content="isCurrentFavorite ? t('layout.unlike') : t('layout.favoritesMusic')" placement="top">
          <el-button circle size="small" class="fav-btn" :class="{ active: isCurrentFavorite }" @click="toggleCurrentFavorite">
            <MfIcon name="Heart" :filled="isCurrentFavorite" :size="16" />
          </el-button>
        </el-tooltip>
        <!-- 音量：点击展开控制条（去掉常驻滑块，更清爽） -->
        <el-popover placement="top" :width="210" trigger="click" v-model:visible="volumePopoverVisible" popper-class="volume-popover">
          <template #reference>
              <el-button circle size="small" :class="{ 'vol-active': volumePopoverVisible }" class="vol-btn" :data-tip="t('layout.volume')">
                <MfIcon :name="playerStore.volume > 0 ? 'volume-2' : 'volume-x'" :size="16" />
              </el-button>
            </template>
          <div class="volume-popover-body">
            <span class="vol-label">{{ t('layout.volume') }}</span>
            <el-slider :model-value="playerStore.volume * 100" @input="(v: number | number[]) => playerStore.setVolume((Array.isArray(v) ? v[0] : v) / 100)" :format-tooltip="(v: number) => `${Math.round(v)}%`" class="volume-pop-slider" :disabled="!playerStore.canVolumeRemote" />
          </div>
        </el-popover>
      </div>
    </footer>

    <!-- ===== 预探测「大面积无源」右上角持久轻提示(状态驱动,手动关闭) ===== -->
    <PreProbeNotice />

    <!-- ===== Queue panel ===== -->
    <transition name="slide-right">
      <div class="queue-panel" v-if="playerStore.showPlaylist">
        <button class="queue-hide-btn" @click="playerStore.togglePlaylistPanel" :title="t('layout.collapseQueue')"><MfIcon name="ChevronRight" :size="16" /></button>
        <div class="queue-header">
          <span>{{ t('layout.playbackQueue') }} ({{ playerStore.queue.length }})</span>
          <div class="queue-actions">
            <el-button size="small" text class="queue-collapse-mobile" @click="playerStore.togglePlaylistPanel"><MfIcon name="ChevronDown" />{{ t('layout.collapse') }}</el-button>
            <el-button size="small" text @click="playerStore.clearQueue">{{ t('layout.clear') }}</el-button>
          </div>
        </div>
        <div class="queue-list" ref="queueListEl">
          <div
            v-for="(song, idx) in playerStore.queue"
            :key="song.id"
            class="queue-item"
            :class="{ active: idx === playerStore.currentIndex }"
            @click="playFromQueue(idx)"
          >
            <div class="queue-cover">
              <img v-if="song.coverArt && queueCoversReady" :src="coverArtUrl(song.coverArt, 80)" loading="lazy" decoding="async" fetchpriority="low" />
              <div v-else class="queue-cover-ph"><MfIcon name="Headphones" /></div>
              <span v-if="idx === playerStore.currentIndex" class="playing-indicator" :class="{ paused: !playerStore.isPlaying }"></span>
            </div>
            <div class="queue-info">
              <div class="queue-title">{{ song.title }}</div>
              <div class="queue-artist">{{ song.artist }}</div>
            </div>
            <div class="queue-duration">{{ formatTime(song.duration) }}</div>
            <el-button circle size="small" text class="queue-remove" @click.stop="removeFromQueue(idx)"><MfIcon name="X" /></el-button>
          </div>
          <div v-if="playerStore.queue.length === 0" class="queue-empty">{{ t('layout.queueEmpty') }}</div>
        </div>
      </div>
    </transition>

    <!-- ===== Queue expand button (shown when the panel is hidden) ===== -->
    <button v-if="!playerStore.showPlaylist && playerStore.currentSong" class="queue-expand-btn" @click="playerStore.togglePlaylistPanel" :title="t('layout.expandQueue')">
      <MfIcon name="List" :size="16" /><span class="queue-expand-count">{{ playerStore.queue.length }}</span>
    </button>

    <!-- ===== Fullscreen play mode (NetEase style) ===== -->
    <transition name="fade">
      <div class="play-mode" v-if="playerStore.playModeVisible && playerStore.currentSong">
        <div class="play-mode-bg"></div>
        <button class="play-mode-close" @click="playerStore.togglePlayMode"><MfIcon name="X" :size="24"  /></button>

        <div class="play-mode-body">
          <!-- Left: rotating disc -->
          <div class="pm-left">
            <div class="pm-disc" :class="{ spinning: playerStore.isPlaying }">
              <img v-if="coverUrl" :src="coverUrl" class="pm-disc-img" loading="eager" decoding="async" fetchpriority="high" />
              <div v-else class="pm-disc-ph"><MfIcon name="Headphones" :size="80"  /></div>
              <div class="pm-disc-hole"></div>
            </div>
            <div class="pm-song-title">{{ playerStore.currentSong.title }}</div>
            <div class="pm-song-artist">{{ playerStore.currentSong.artist }}</div>
            <div class="pm-song-album" v-if="playerStore.currentSong.album">{{ playerStore.currentSong.album }}</div>
          </div>

          <!-- Right: scrolling lyrics -->
          <div class="pm-right" ref="lyricsContainer">
            <div class="pm-lyrics">
              <div
                v-for="(line, i) in playerStore.lyrics"
                :key="i"
                class="pm-lyric-line"
                :class="{ active: i === playerStore.currentLyricIndex }"
              >{{ line.text }}</div>
              <div v-if="playerStore.lyrics.length === 0" class="pm-lyrics-empty">{{ t('layout.noLyrics') }}</div>
            </div>
          </div>
        </div>

        <!-- Bottom: controls -->
        <div class="play-mode-controls">
          <div class="pm-progress">
            <span class="time">{{ formatTime(playerStore.currentTime) }}</span>
            <el-slider :model-value="playerStore.progress" @input="(v: number | number[]) => playerStore.seekPercent(Array.isArray(v) ? v[0] : v)" :show-tooltip="false" class="pm-slider" :disabled="!playerStore.canSeekRemote" />
            <span class="time">{{ formatTime(playerStore.duration) }}</span>
          </div>
          <div class="pm-buttons">
            <el-tooltip :content="playModeTooltip" placement="top">
              <el-button circle size="small" @click="playerStore.cyclePlayMode" :type="playerStore.playMode !== 'order' ? 'primary' : ''" class="ctrl-btn">
                <MfIcon :name="playModeIconName" :size="18" />
              </el-button>
            </el-tooltip>
            <el-tooltip :content="t('layout.prevTrack')" placement="top">
              <el-button circle @click="playerStore.prev" class="ctrl-btn pm-nav-btn" :disabled="!playerStore.canNextPrevRemote"><MfIcon name="SkipBack" :size="26" /></el-button>
            </el-tooltip>
            <el-tooltip :content="playerStore.isPlaying ? t('layout.pause') : t('layout.play')" placement="top">
              <el-button circle @click="playerStore.togglePlay" type="primary" class="ctrl-btn pm-play-btn" :disabled="!playerStore.canPauseRemote && playerStore.isPlaying">
                <MfIcon :name="playerStore.isPlaying ? 'pause' : 'play'" :size="30" />
              </el-button>
            </el-tooltip>
            <el-tooltip :content="t('layout.nextTrack')" placement="top">
              <el-button circle @click="playerStore.next" class="ctrl-btn pm-nav-btn" :disabled="!playerStore.canNextPrevRemote"><MfIcon name="SkipForward" :size="26" /></el-button>
            </el-tooltip>
            <el-tooltip :content="t('layout.addToPlaylist')" placement="top">
              <el-button circle size="small" @click="openAddToPlaylist"><MfIcon name="Plus" /></el-button>
            </el-tooltip>
            <el-tooltip :content="isCurrentFavorite ? t('layout.unlike') : t('layout.favoritesMusic')" placement="top">
              <el-button
                circle
                size="small"
                class="fav-btn pm-fav-btn"
                :class="{ active: isCurrentFavorite }"
                @click="toggleCurrentFavorite"
              >
                <MfIcon name="Heart" :filled="isCurrentFavorite" :size="18" />
              </el-button>
            </el-tooltip>
          </div>
          <!-- 移动端:倍速放在最底部一行(添加到歌单下方),与桌面播放条一致 -->
          <div v-if="isMobile" class="pm-extra">
            <span class="pm-extra-label">{{ t("layout.playbackRate") }}</span>
            <el-select
              v-if="playerStore.canSetPlaybackRate"
              :model-value="playerStore.uiPlaybackRate"
              size="small"
              class="study-rate pm-rate"
              @change="onPlaybackRate"
            >
              <el-option v-for="r in studyRates" :key="r" :label="`${r}x`" :value="r" />
            </el-select>
          </div>
        </div>
      </div>
    </transition>

    <!-- ===== Add to playlist dialog ===== -->
    <el-dialog v-model="showPlaylistDialog" :title="t('layout.addToPlaylist')" width="420px" :append-to-body="true">
      <div class="playlist-dialog-song" v-if="playlistTargetSong">
        {{ t('layout.addToPlaylistPrompt', { title: playlistTargetSong.title, artist: playlistTargetSong.artist }) }}
      </div>
      <div class="playlist-search">
        <el-input v-model="addPl.keyword" :placeholder="t('playlistPicker.searchPlaceholder')" prefix-icon="Search" clearable />
        <div class="playlist-count">{{ t('playlistPicker.countInfo', { loaded: addPl.items.length, total: addPl.total }) }}</div>
      </div>
      <div class="playlist-list" v-loading="addPl.loading" @scroll="onPlaylistScroll">
        <div
          v-for="pl in addPl.items"
          :key="pl.id"
          class="playlist-item"
          :class="{ active: addingPlaylistId === pl.id }"
          @click="addToPlaylist(pl)"
        >
          <MfIcon name="List" class="pl-icon"  />
          <div class="pl-info">
            <div class="pl-name">{{ pl.name }}</div>
            <div class="pl-meta">{{ t('layout.trackCount', { count: pl.songCount }) }}</div>
          </div>
          <MfIcon name="Loader2" v-if="addingPlaylistId === pl.id" class="is-loading"  spin />
        </div>
        <div v-if="addPl.items.length === 0 && !addPl.loading" class="empty-tip">
          {{ addPl.keyword.trim() ? t('playlistPicker.noMatch') : t('layout.noPlaylistCreate') }}
        </div>
      </div>
      <div class="create-playlist-row">
        <el-input v-model="newPlaylistName" :placeholder="t('layout.newPlaylistPlaceholder')" clearable @keyup.enter="createAndAdd" />
        <el-button type="primary" @click="createAndAdd" :disabled="!newPlaylistName">{{ t('layout.createAndAdd') }}</el-button>
      </div>
    </el-dialog>

    <!-- 全局：右键菜单 / 长按操作面板 / 添加到歌单 / 歌曲信息 -->
    <GlobalItemUI />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { useAuthStore } from "@/stores/auth";
import { usePlayerStore } from "@/stores/player";
import { useFavoritesStore } from "@/stores/favorites";
import GlobalItemUI from "@/components/GlobalItemUI.vue";
import PreProbeNotice from "@/components/PreProbeNotice.vue";
import { ElMessage } from "element-plus";
import { formatApiError } from "@/api";
import api from "@/api";
import { usePagedPlaylists } from "@/composables/usePagedPlaylists";
import { PERM } from "@/utils/perms";
import { coverUrl as coverArtUrl } from "@/utils/cover";
import { peerKindLabel as peerKindLabelOf } from "@/utils/peerLabel";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const authStore = useAuthStore();
const playerStore = usePlayerStore();
const favoritesStore = useFavoritesStore();

// 流转播放初始化(恢复投屏目标 + 注册本机 peer + 连 WS + 建 20s 轮询)会打两次全量
// /v1/peers:实测单次 809ms / 329KB,与首页首屏的 3 个关键 XHR 同时发出会争用
// HTTP/1.1 同源的 6 条连接、把首屏内容往后挤。改为「首屏绘制后自动延迟拉」——
// 功能不变,只是设备列表 / WS 晚约 1s 就绪;原 onMounted 的两步时序保持不变。
let playerPeersStarted = false;
let playerPeersTimer: ReturnType<typeof setTimeout> | null = null;
let playerPeersDisposed = false; // 外壳卸载(登出 → /login)后不得再触发初始化

let playerPeersQueued = false;

async function initPlayerPeers(): Promise<void> {
  if (playerPeersStarted || playerPeersDisposed) return;
  playerPeersStarted = true;
  playerPeersQueued = false;
  if (playerPeersTimer) {
    clearTimeout(playerPeersTimer);
    playerPeersTimer = null;
  }
  await playerStore.restoreCast().catch(() => {});
  await playerStore.initLocalPeer().catch(() => {});
}

function schedulePlayerPeers(): void {
  if (playerPeersStarted || playerPeersQueued || playerPeersDisposed) return;
  playerPeersQueued = true;
  // 投屏/peer 状态恢复要拉全量 /v1/peers（几百 KB）并起 2s 队列轮询。原来的「双 rAF + 1s」
  // 会让它正好落在 0.5-1.5s —— 与业务首屏接口（如音乐下载页的 config/sources）同源抢那 6 条连接。
  // 改为「至少 1.2s 后、且主线程进入空闲时」再恢复：首屏接口先走完，设备列表晚到一点不影响使用。
  // 后台标签页 rAF 会被节流，idle 回调靠 timeout 兜底。
  const start = () => void initPlayerPeers();
  playerPeersTimer = setTimeout(() => {
    playerPeersTimer = null;
    if (playerPeersDisposed) { playerPeersQueued = false; return; }
    // 必须挂在 window 上调用（裸调函数引用在部分浏览器会 Illegal invocation）。
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(start, { timeout: 1500 });
    else start();
  }, 1200);
}

// 侧边栏 hover 预热重型子页面的路由 chunk：「音乐下载」页含 14 个按需 chunk（~80KB），
// 点击后才开始下载相当于把首屏骨架整体往后推 300ms 左右。鼠标移到菜单项就先 import()，
// 真正点击时模块已在缓存里。只预热，不改变任何业务时序；失败静默（下一次点击仍会正常加载）。
const routePrefetchers: Record<string, () => Promise<unknown>> = {
  "/songs": () => import("@/views/Music/index.vue"),
  "/genres": () => import("@/views/Genres/index.vue"),
  "/albums": () => import("@/views/Albums/index.vue"),
  "/artists": () => import("@/views/Artists/index.vue"),
  "/playlists": () => import("@/views/Playlists/index.vue"),
  "/favorites": () => import("@/views/Favorites/index.vue"),
  "/groups": () => import("@/views/Groups/index.vue"),
  "/flows": () => import("@/views/Flows/index.vue"),
  "/history": () => import("@/views/History/index.vue"),
  "/study": () => import("@/views/Study/index.vue"),
  "/audio": () => import("@/views/Audio/index.vue"),
  "/settings": () => import("@/views/Settings/index.vue"),
  "/admin/plugins": () => import("@/views/admin/Plugins/index.vue"),
  "/admin/sources": () => import("@/views/admin/Sources/index.vue"),
  "/admin/fetch": () => import("@/views/admin/Fetch/index.vue"),
  "/admin/users": () => import("@/views/admin/Users/index.vue"),
};
const prefetchedRoutes = new Set<string>();
const prefetchTimers = new Map<string, ReturnType<typeof setTimeout>>();
function prefetchRoute(path: string): void {
  if (prefetchedRoutes.has(path) || prefetchTimers.has(path)) return;
  const load = routePrefetchers[path];
  if (!load) return;
  // 悬停 120ms 才真正预热:避免鼠标划过侧栏时误下载重型页面(播放器/插件管理)。
  prefetchTimers.set(path, setTimeout(() => {
    prefetchTimers.delete(path);
    prefetchedRoutes.add(path);
    load().catch(() => prefetchedRoutes.delete(path));
  }, 120));
}


onMounted(() => {
  if (!authStore.isLoggedIn) return;
  schedulePlayerPeers();
});
const sidebarCollapsed = ref(false);

// ===== Responsive layout state =====
const isMobile = ref(false);
const mobileNavOpen = ref(false);
const controlsDrawerOpen = ref(false);
/** 展开/收起动画：按位移宽度换算时长（px/s），宽度越大时长越长，体感速度一致 */
const SLIDE_SPEED = 600;
const rootStyle = () => document.documentElement.style;
function applyMotionDurations(w: number) {
  const isM = w < 768;
  const queueW = isM ? Math.min(240, (w - 48) * 2 / 3) : 360;  // 队列面板宽度=滑入位移
  const popW = Math.min(280, w * 0.82);                     // 播放控件弹窗宽度
  rootStyle().setProperty('--queue-slide-dur', `${Math.round(queueW / SLIDE_SPEED * 1000)}ms`);
  rootStyle().setProperty('--pop-expand-dur', `${Math.round(popW / SLIDE_SPEED * 1000)}ms`);
}
function updateViewport() { isMobile.value = window.innerWidth < 768; applyMotionDurations(window.innerWidth); }
updateViewport();
window.addEventListener("resize", updateViewport);
// 切到后台标签页时给 <html> 挂 .tab-hidden，配合 CSS 停掉全屏极光动画/模糊，
// 避免后台标签持续占用 GPU 合成器拖慢浏览器其它页面；回到前台时还原。
function syncTabVisibility() {
  document.documentElement.classList.toggle("tab-hidden", document.visibilityState === "hidden");
}
// 更早降负载：浏览器切换标签的滑动动画发生时页面仍 visible，但 window 往往会先
// blur（或触发 pagehide/freeze）。借这些时机提前挂 .tab-hidden，让切换动画开始时
// 那几层全屏模糊已经 demote，避免在华为等弱 GPU 上掉帧。回到前台(且仍可见)再还原。
function pauseForGesture() {
  document.documentElement.classList.add("tab-hidden");
}
function resumeFromGesture() {
  if (document.visibilityState === "visible") {
    document.documentElement.classList.remove("tab-hidden");
  }
}
// 关标签页时给服务端发一条「主动告别」，让本实例立刻转为离线（清掉预探测等空转开销），
// 不必等心跳超时。用 keepalive fetch：普通 fetch 在页面卸载时会被浏览器直接砍掉。
// 注意 bfcache：pagehide 也可能只是页面进了前进/后退缓存（persisted=true），此时页面
// 并没真的消失。那种情况下后端会短暂标离线，回到页面后下一次心跳（≤30s）自动恢复，
// 队列始终不受影响，所以这里统一发、不做 persisted 分流。
function reportOfflineOnPageHide() {
  playerStore.reportOffline();
}
document.addEventListener("visibilitychange", syncTabVisibility);
window.addEventListener("blur", pauseForGesture);
window.addEventListener("focus", resumeFromGesture);
window.addEventListener("pagehide", pauseForGesture);
window.addEventListener("pagehide", reportOfflineOnPageHide);
window.addEventListener("freeze", pauseForGesture);
syncTabVisibility();
onUnmounted(() => {
  // 延迟排期尚未触发就卸载(登出 → /login):置位并清表,避免悬挂回调在卸载后再打 /v1/peers。
  playerPeersDisposed = true;
  if (playerPeersTimer) {
    clearTimeout(playerPeersTimer);
    playerPeersTimer = null;
  }
  window.removeEventListener("resize", updateViewport);
  document.removeEventListener("visibilitychange", syncTabVisibility);
  window.removeEventListener("blur", pauseForGesture);
  window.removeEventListener("focus", resumeFromGesture);
  window.removeEventListener("pagehide", pauseForGesture);
  window.removeEventListener("pagehide", reportOfflineOnPageHide);
  window.removeEventListener("freeze", pauseForGesture);
  document.documentElement.classList.remove("tab-hidden");
});

function onLogoClick() {
  if (isMobile.value) mobileNavOpen.value = false;
  else sidebarCollapsed.value = !sidebarCollapsed.value;
}
function closeMobileNav() { if (isMobile.value) mobileNavOpen.value = false; }
const lyricsContainer = ref<HTMLElement | null>(null);
const queueListEl = ref<HTMLElement | null>(null);

// Add-to-playlist dialog state
const showPlaylistDialog = ref(false);
const playlistTargetSong = ref<any>(null);
// 歌单列表分页 + 名称搜索(后端 /rest/getPlaylists 支持 size/offset/query)。
const addPl = usePagedPlaylists();
const addingPlaylistId = ref("");
const newPlaylistName = ref("");

const isCurrentFavorite = computed(() => {
  const s = playerStore.currentSong;
  return s ? favoritesStore.isFavorite(s.id) : false;
});

const activeMenu = computed(() => route.path);

// 按路由映射主题：favorites→红, history→绿, 其余→蓝
const pageTheme = computed(() => {
  const p = route.path;
  if (p.startsWith("/favorites")) return "fnos-theme-red";
  if (p.startsWith("/history")) return "fnos-theme-green";
  return "fnos-theme-blue";
});
const coverUrl = computed(() => {
  if (!playerStore.currentSong) return "";
  return playerStore.getCoverUrl(playerStore.currentSong.coverArt || playerStore.currentSong.id);
});

const playModeIconName = computed(() => {
  switch (playerStore.playMode) {
    case "one": return "repeat-1";
    case "all": return "repeat";
    case "shuffle": return "shuffle";
    default: return "list-ordered";
  }
});
// 学习音频倍速(复用同一播放条,只在播放学习内容时出现)
const studyRates = [0.75, 1, 1.25, 1.5, 1.75, 2];
// 倍速:同一控件同时服务本机播放与远端遥控(投屏播放器/群组/混合群组)。
function onPlaybackRate(v: any) { playerStore.setPlaybackRate(Number(v) || 1); }
const playModeTooltip = computed(() => {
  switch (playerStore.playMode) {
    case "one": return t("layout.playMode.one");
    case "all": return t("layout.playMode.all");
    case "shuffle": return t("layout.playMode.shuffle");
    default: return t("layout.playMode.order");
  }
});

function formatTime(seconds: number) { const m = Math.floor(seconds / 60); const s = Math.floor(seconds % 60); return `${m}:${s.toString().padStart(2, "0")}`; }

function handleCommand(cmd: string) {
  if (cmd === "logout") { authStore.logout(); router.push("/login"); }
}

function playFromQueue(idx: number) {
  const song = playerStore.queue[idx];
  if (song) playerStore.playSong(song);
}

function removeFromQueue(idx: number) { playerStore.removeFromQueue(idx); }

async function openAddToPlaylist() {
  const song = playerStore.currentSong;
  if (!song) return;
  playlistTargetSong.value = song;
  showPlaylistDialog.value = true;
  newPlaylistName.value = "";
  await addPl.load(true);
}

/** 歌单列表滚动到底部时自动加载下一页。 */
function onPlaylistScroll(e: Event) {
  const el = e.target as HTMLElement;
  if (el.scrollHeight - el.scrollTop - el.clientHeight <= 24) addPl.loadMore();
}

async function addToPlaylist(pl: any) {
  if (!playlistTargetSong.value || addingPlaylistId.value) return;
  addingPlaylistId.value = pl.id;
  try {
    await api.post("/rest/updatePlaylist", { playlistId: pl.id, songIdToAdd: playlistTargetSong.value.id });
    ElMessage.success(t("layout.addedToPlaylist", { name: pl.name }));
    showPlaylistDialog.value = false;
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("layout.addFailed"));
  } finally {
    addingPlaylistId.value = "";
  }
}

async function createAndAdd() {
  if (!newPlaylistName.value || !playlistTargetSong.value) return;
  if (addingPlaylistId.value) return;
  addingPlaylistId.value = "new";
  try {
    const res = await api.post("/rest/createPlaylist", { name: newPlaylistName.value, songId: playlistTargetSong.value.id });
    ElMessage.success(t("layout.createdAndAdded", { name: newPlaylistName.value }));
    showPlaylistDialog.value = false;
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("layout.createFailed"));
  } finally {
    addingPlaylistId.value = "";
  }
}

async function toggleCurrentFavorite() {
  const song = playerStore.currentSong;
  if (!song) return;
  try {
    const fav = await favoritesStore.toggleFavorite(song.id);
    ElMessage.success(fav ? t("layout.favAdded") : t("layout.favRemoved"));
  } catch (e: any) { ElMessage.error(e.message || t("layout.operationFailed")); }
}

const dlnaScanning = ref(false);

const peerSwitcherVisible = ref(false);
const volumePopoverVisible = ref(false);

/* ===== 群组管理模式(动态组成员勾选) =====
   点群组行 = 进入/退出该组的管理模式(不切遥控);管理模式下每个设备型播放器
   (dlna / sendspin)行尾出现勾选框:勾选 = 加入群组,取消 = 退出群组,与客户端
   「点群组选中 → 设备圆下 +/−」和 HA 卡片「群组管理模式 → 设备徽标 +/−」同一套
   后端语义(POST /v1/groups/:id/members {add,remove})。
   memberIds 命名空间与 peerId 一致(sendspin:<clientId> / dlna:<deviceId>;
   历史数据里的裸 id ≡ DLNA,匹配前归一化)。 */
const groupManageId = ref("");
const groupMembers = ref<Set<string>>(new Set());
const groupBusy = ref(false);

function isGroupPeer(p: any): boolean {
  return typeof p?.peerId === "string" && p.peerId.startsWith("group:");
}

// 管理模式下能被勾选的行:设备型(dlna / sendspin)。组不能嵌组,本机不进组。
function groupCheckable(p: any): boolean {
  if (!groupManageId.value) return false;
  const id = String(p?.peerId || "");
  return id.startsWith("dlna:") || id.startsWith("sendspin:");
}

function inSelectedGroup(p: any): boolean {
  return groupMembers.value.has(String(p?.peerId || ""));
}

async function toggleGroupManage(p: any) {
  if (!isGroupPeer(p)) return;
  const gid = p.peerId;
  if (groupManageId.value === gid) {
    // 再点一次 = 退出管理模式(控制目标保持在该群组)。
    groupManageId.value = "";
    groupMembers.value = new Set();
    return;
  }
  // 点群组 = 把 MINI 播放器栏切换为该群组 + 进入管理模式(勾选框出现)。
  // 注意:不关弹窗/抽屉 —— 用户还要在列表里勾选成员(与 onSwitchPeer 的差异)。
  await playerStore.switchPeer(gid);
  if (groupBusy.value) return;
  groupBusy.value = true;
  try {
    const res = await api.get("/rest/api/v1/groups");
    const hit = (res.data?.groups || []).find((g: any) => g.id === gid.slice(6) || `group:${g.id}` === gid);
    // 裸 id(历史数据) ≡ DLNA,统一补 dlna: 前缀再与 peerId 匹配。
    const ids = (hit?.memberIds || []).map((m: string) =>
      m.includes(":") ? m : `dlna:${m}`
    );
    groupManageId.value = gid;
    groupMembers.value = new Set(ids);
  } catch (e: any) {
    ElMessage.error(formatApiError(e));
  } finally {
    groupBusy.value = false;
  }
}

async function toggleGroupMember(p: any) {
  const gid = groupManageId.value;
  if (!gid || groupBusy.value) return;
  const peerId = String(p.peerId);
  const joining = !groupMembers.value.has(peerId);
  groupBusy.value = true;
  try {
    await api.post(`/rest/api/v1/groups/${gid.slice(6)}/members`, joining ? { add: [peerId] } : { remove: [peerId] });
    const next = new Set(groupMembers.value);
    if (joining) next.add(peerId); else next.delete(peerId);
    groupMembers.value = next;
    ElMessage.success(joining ? t("layout.groupJoined", { name: playerStore.peerDisplayName(p) }) : t("layout.groupLeft", { name: playerStore.peerDisplayName(p) }));
    playerStore.refreshPeers();
  } catch (e: any) {
    ElMessage.error(formatApiError(e));
  } finally {
    groupBusy.value = false;
  }
}

/* ===== 手机端滑动/系统返回关闭所有弹窗 =====
   思路：任一弹窗（播放模式/播放列表/更多/音量/侧边栏）打开时 history.pushState
   占位（URL 不变），系统返回手势触发 popstate 时按优先级关闭最上层弹窗并重新
   占位；全部弹窗关闭后 back() 消费占位，使下一次返回恢复正常路由后退。 */
const overlaySources = [
  () => playerStore.playModeVisible,
  () => playerStore.showPlaylist,
  () => volumePopoverVisible.value,
  () => mobileNavOpen.value,
  () => controlsDrawerOpen.value,
];
function closeTopOverlay(): boolean {
  if (playerStore.playModeVisible) { playerStore.playModeVisible = false; return true; }
  if (playerStore.showPlaylist) { playerStore.showPlaylist = false; return true; }
  if (volumePopoverVisible.value) { volumePopoverVisible.value = false; return true; }
  if (mobileNavOpen.value) { mobileNavOpen.value = false; return true; }
  if (controlsDrawerOpen.value) { controlsDrawerOpen.value = false; return true; }
  return false;
}
/* ===== 手机端滑动返回关闭所有弹窗 =====
   左缘右滑手势（iOS 风格）→ 关闭最上层弹窗（播放模式/播放列表/更多/音量/侧边栏）。
   纯应用内手势，不触碰 history，避免与 vue-router 的 history state 冲突。 */
let overlayPrevOpen = false;
watch(overlaySources, (now) => {
  if (!isMobile.value) { overlayPrevOpen = now.some(Boolean); return; }
  overlayPrevOpen = now.some(Boolean);
}, { flush: "sync" });
function anyOverlayOpen(): boolean {
  return playerStore.playModeVisible || playerStore.showPlaylist ||
    volumePopoverVisible.value || mobileNavOpen.value || controlsDrawerOpen.value;
}
// 手势状态
let swipeStartX = 0;
let swipeStartY = 0;
let swipeStartT = 0;
let swipeActive = false;
function onSwipeTouchStart(e: TouchEvent) {
  if (!isMobile.value) return;
  const t = e.touches[0];
  if (t.clientX > 44) return;             // 仅从左缘开始的手势
  swipeStartX = t.clientX;
  swipeStartY = t.clientY;
  swipeStartT = Date.now();
  swipeActive = true;
  // 仅在确认是左缘手势后才挂上 move/end（且为 passive:false 以便按需 preventDefault）。
  // 平时不挂载全局 touchmove 监听，避免每帧 touchmove 都阻塞滚动（低端安卓卡顿源）。
  window.addEventListener("touchmove", onSwipeTouchMove, { passive: false });
  window.addEventListener("touchend", onSwipeTouchEnd, { passive: false });
}
function onSwipeTouchMove(e: TouchEvent) {
  if (!swipeActive) return;
  const t = e.touches[0];
  const dx = t.clientX - swipeStartX;
  const dy = t.clientY - swipeStartY;
  // 判定为右滑手势后阻止默认（避免触发浏览器边缘返回/滚动冲突）
  if (dx > 10 && Math.abs(dy) < 40) e.preventDefault();
}
function onSwipeTouchEnd(e: TouchEvent) {
  // 手势结束即卸载 move/end，避免遗留阻塞滚动的全局监听
  window.removeEventListener("touchmove", onSwipeTouchMove);
  window.removeEventListener("touchend", onSwipeTouchEnd);
  if (!swipeActive) { swipeActive = false; return; }
  swipeActive = false;
  if (!isMobile.value) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - swipeStartX;
  const dy = t.clientY - swipeStartY;
  const dt = Date.now() - swipeStartT;
  // 右滑 > 70px、水平为主、快速滑动
  if (dx > 70 && Math.abs(dy) < 60 && dt < 600) {
    if (anyOverlayOpen()) closeTopOverlay();
    else history.back();                  // 无弹窗：放行系统返回
  }
}
window.addEventListener("touchstart", onSwipeTouchStart, { passive: true });
onUnmounted(() => {
  window.removeEventListener("touchstart", onSwipeTouchStart);
  window.removeEventListener("touchmove", onSwipeTouchMove);
  window.removeEventListener("touchend", onSwipeTouchEnd);
});

async function onSwitchPeer(peerId: string) {
  peerSwitcherVisible.value = false;
  await playerStore.switchPeer(peerId);
  playerStore.refreshPeers();
}

async function onControlsSwitchPeer(peerId: string) {
  controlsDrawerOpen.value = false;
  await playerStore.switchPeer(peerId);
  playerStore.refreshPeers();
}

function peerPlayingTitle(p: any): string {
  if (!p.queue || !p.queue.isActive) return "";
  const items = p.queue.items || [];
  const idx = p.queue.currentIndex;
  if (idx >= 0 && items[idx]?.title) return items[idx].title;
  return "";
}

// 别的本机实例(不是自己那条)的类别标签:按客户端上报的 platform 显示。
// 网页端拿不到电脑名,platform 恒为 web → 「Web」;安卓/Windows 客户端各自上报。
// 播放端类别标签:唯一口径见 utils/peerLabel(与 Flows 目标选择器共用)。
// 关键:「本机」只属于**与自己同一个 peerId**那台;别的实例显示它所属的模块
// (客户端 / 本机)。历史 bug 是此处兜底返回「本机」,而调用它的条件恰恰
// 是「不是自己那条」,于是另一台客户端被谎报成「本机」。
function peerKindLabel(p: any): string {
  return peerKindLabelOf(p, t, playerStore.localPeerId);
}

async function scanDlnaDevices() {
  if (dlnaScanning.value) return;
  dlnaScanning.value = true;
  try {
    const res = await api.post("/rest/api/v1/dlna/scan");
    const count = (res.data.devices || []).length;
    await playerStore.refreshPeers();
    ElMessage.success(t("layout.scanComplete", { count }));
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("layout.scanFailed"));
  } finally { dlnaScanning.value = false; }
}

nextTick(() => {
  if (!authStore.isLoggedIn) return;
  // 收藏 id 集合:歌曲行红心状态要用(轻量接口,有在途去重)。
  // 原此处还会再调 preloadHome() 预热列表第一页,该预热已移除(见 stores/preload.ts)。
  favoritesStore.loadFavorites();
});

watch(() => playerStore.currentLyricIndex, async (idx) => {
  if (idx < 0) return;
  await nextTick();
  const container = lyricsContainer.value;
  if (!container) return;
  const lines = container.querySelectorAll(".pm-lyric-line");
  const active = lines[idx] as HTMLElement | undefined;
  if (!active) return;
  const cRect = container.getBoundingClientRect();
  const aRect = active.getBoundingClientRect();
  const targetTop = container.scrollTop + (aRect.top - cRect.top) - container.clientHeight / 2 + active.clientHeight / 2;
  container.scrollTo({ top: targetTop, behavior: "smooth" });
});

// 队列打开定位(与客户端 play_queue_sheet 同一套语义):
// 1) 一次精确定位 —— 行高恒定,用「当前项矩形 − 视口中心」直接算出目标
//    scrollTop 一次赋值落地,不再 smooth 逐帧滚动(打开瞬间不该看到滚动过程);
// 2) 封面延载 —— 定位落地前所有行只渲染占位块,零封面请求;落地后(下一帧)才
//    解锁真 <img>,避免打开瞬间一屏封面请求挤占主线程/带宽把定位带偏。
const queueCoversReady = ref(false);

function centerQueueItem(list: HTMLElement, active: HTMLElement) {
  const listRect = list.getBoundingClientRect();
  const itemRect = active.getBoundingClientRect();
  const target =
    list.scrollTop +
    (itemRect.top - listRect.top) -
    list.clientHeight / 2 +
    itemRect.height / 2;
  const max = Math.max(0, list.scrollHeight - list.clientHeight);
  list.scrollTop = Math.min(Math.max(target, 0), max);
}

async function scrollQueueToCurrent(options: { force?: boolean } = {}) {
  const idx = playerStore.currentIndex;
  if (idx < 0) return;
  await nextTick();
  const list = queueListEl.value;
  if (!list) return;
  const active = list.querySelector<HTMLElement>(".queue-item.active");
  if (!active) return;
  if (options.force != true) {
    // 非打开触发(切歌):用户正悬停/浏览队列时不打断,仅目标不可见才定位。
    if (list.matches(":hover")) return;
    const listRect = list.getBoundingClientRect();
    const itemRect = active.getBoundingClientRect();
    if (itemRect.top >= listRect.top && itemRect.bottom <= listRect.bottom) return;
  }
  centerQueueItem(list, active);
  // 兜底:面板带 slide-right 过渡,首帧测量可能早于布局稳定,下一帧再校一次。
  requestAnimationFrame(() => {
    const l = queueListEl.value;
    const a = l?.querySelector<HTMLElement>(".queue-item.active");
    if (l == null || a == null) return;
    centerQueueItem(l, a);
    // 定位落地:解锁真封面(此前所有行都是占位)。
    queueCoversReady.value = true;
  });
}

watch(() => playerStore.currentIndex, () => void scrollQueueToCurrent());
watch(() => playerStore.showPlaylist, (open) => {
  // 每次打开重走「定位 → 解锁封面」;关闭即回到未解锁,下次打开仍是零封面请求。
  queueCoversReady.value = false;
  if (open) void scrollQueueToCurrent({ force: true });
});

// 「流转播放」打开时立刻刷一次 peers。
// 客户端实例(安卓 / Windows)的当前曲在 WS 推送里是**摘要态**(大队列 items 置空)
// 拿不到,只有全量刷新才有;轮询间隔内打开弹窗时先补这一下,避免看到过期状态。
// 只有「打开」才拉,关闭不拉;失败静默(store 内保持上一次列表)。
watch(peerSwitcherVisible, (open) => {
  if (open) void playerStore.refreshPeersNow();
});
watch(controlsDrawerOpen, (open) => {
  if (open) void playerStore.refreshPeersNow();
});
</script>

<style lang="scss" scoped>
/* ===== Layout (CSS Grid): sidebar | main  /  player-bar ===== */
.main-layout {
  --current-sidebar: var(--fnos-sidebar-width);
  display: grid;
  grid-template-columns: var(--current-sidebar) 1fr;
  grid-template-rows: 1fr;            /* 播放器改为悬浮退出 grid */
  height: 100vh;
  overflow: hidden;
  position: relative;                 /* 是 .player-bar 绝对定位的锚点 */
  background: transparent;            /* 背景由全屏 .app-bg 承载（平铺整个页面） */
}
.main-layout:has(.sidebar.collapsed) { --current-sidebar: var(--fnos-sidebar-collapsed); }

/* ===== Mobile chrome (only visible < 768px) ===== */
.mobile-header { display: none; }
.sidebar-overlay { display: none; }
.player-bar-mobile { display: none; }

/* ===== Sidebar ===== */
.sidebar {
  grid-column: 1;
  grid-row: 1;
  width: 100%;
  margin: 14px;                /* 恢复原始悬浮卡片样式：四周留白 */
  border-radius: var(--fnos-radius-lg);
  /* 浮动圆角面板：略不透明纯色底近似玻璃（去 backdrop-filter，免合成层/重算模糊） */
  background: rgba(24, 22, 34, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.07);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  color: var(--fnos-text-primary);
  display: flex;
  flex-direction: column;
  transition: background 0.3s ease, box-shadow 0.3s ease;
  flex-shrink: 0;
  border-right: none;
  position: relative;
  z-index: 50;
  overflow: hidden;

  .logo {
    display: flex;
    align-items: center;
    padding: 18px 18px;
    cursor: pointer;
    gap: 10px;
    height: var(--fnos-topbar-height);
    flex-shrink: 0;
    .logo-img { width: 32px; height: 32px; border-radius: 8px; flex-shrink: 0; box-shadow: 0 4px 12px rgba(246, 44, 85, 0.35); }
    .logo-text { font-size: 17px; font-weight: 600; white-space: nowrap; letter-spacing: 0.3px; }
  }

  .sidebar-menu {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;   /* 禁止横向滚动（选中高亮/菜单项导致的 30px 级超宽不再可左右滑动） */
    padding: 8px 0;
    background: transparent;
    /* 标题栏展开时空间充足，隐藏滚动条（仍保留滚动能力，避免矮屏内容裁切） */
    scrollbar-width: none;
    -ms-overflow-style: none;
    &::-webkit-scrollbar { display: none; }
    :deep(.el-menu) { background: transparent; border-right: none; }
    :deep(.el-menu-item) {
      height: 40px;
      line-height: 40px;
      margin: 2px 12px;
      padding-left: 14px !important;
      border-radius: 8px;
      font-size: 14px;
      color: var(--fnos-text-secondary) !important;
      background: transparent !important;
      position: relative;
      /* 图标与文字间距统一为 8px，与底部用户名区 (user-info gap: 8px) 一致 */
      gap: 8px;
      &:hover {
        background: rgba(255, 255, 255, 0.06) !important;
        color: var(--fnos-text-primary) !important;
      }
      &.is-active {
        background: linear-gradient(90deg, rgba(246, 44, 85, 0.22) 0%, rgba(246, 44, 85, 0.06) 100%) !important;
        color: var(--fnos-red) !important;
        &::before {
          content: '';
          position: absolute;
          left: 0; top: 8px; bottom: 8px;
          width: 3px;
          background: var(--fnos-red);
          border-radius: 0 2px 2px 0;
          box-shadow: 0 0 12px rgba(246, 44, 85, 0.6);
        }
      }
    }
    :deep(.el-divider) {
      border-color: rgba(255, 255, 255, 0.08);
      margin: 12px 16px;
    }
  }

  .sidebar-footer {
    padding: 12px;
    /* 移除 border-top —— 侧栏底部与上方菜单区是一整块连续画布 */
    border-top: none;
    flex-shrink: 0;
    .user-info {
      display: flex;
      align-items: center;
      gap: 8px;
      color: var(--fnos-text-secondary);
      cursor: pointer;
      padding: 8px 10px;
      border-radius: 8px;
      font-size: 14px;
      &:hover { background: rgba(255, 255, 255, 0.06); color: var(--fnos-text-primary); }
    }
  }
}

/* ===== Main content ===== */
.main-content {
  grid-column: 2;
  grid-row: 1;
  position: relative;
  overflow: hidden;
  z-index: 1;                /* 位于全屏 .app-bg 之上 */
  isolation: isolate;        /* 内容独立层叠上下文 */
}
/* 内层滚动容器，让 page-canvas 始终覆盖可视区而不随内容滚动 */
.main-scroll {
  position: relative;
  z-index: 1;
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
}

/* ===== Floating player pill (overlays content; content scrolls BEHIND) ===== */
.player-bar {
  /* 绝对定位悬浮 —— 居中窄药丸 */
  position: absolute;
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%);
  /* 常驻倍速选择器后,播放条整体加宽一个倍速按钮的宽度,避免控件挤压重叠 */
  width: min(958px, calc(100% - 160px));
  height: 84px;
  border-radius: 999px;
  background: rgba(15, 14, 22, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.50), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  overflow: hidden;
  display: flex;
  align-items: center;
  padding: 0 22px 0 32px;
  gap: 12px;
  z-index: 50;

  .player-left {
    position: relative;
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    gap: 8px;
    width: 230px;
    flex-shrink: 0;
    cursor: pointer;
    overflow: hidden;
    border-radius: 14px;
    .np-main {
      display: flex;
      align-items: center;
      gap: 12px;
      min-height: 52px;
      margin-top: 10px;
    }
    .player-cover {
      width: 52px; height: 52px;
      border-radius: 8px;
      object-fit: cover;
      flex-shrink: 0;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
    }
    .player-cover-placeholder {
      width: 52px; height: 52px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.06);
      display: flex; align-items: center; justify-content: center;
      color: rgba(255, 255, 255, 0.4);
      flex-shrink: 0;
    }
    .player-song-info {
      flex: 1; min-width: 0;
      .player-title { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .player-artist { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .player-lyric { color: var(--fnos-yellow); }
    }
    /* 默认：仅一根可视细线（不显示时间、不可拖） */
    .np-progress-thin {
      position: relative;
      height: 16px;
      display: flex;
      align-items: center;
      cursor: pointer;
      margin-top: auto;
      .np-progress-line {
        position: relative;
        width: 100%;
        height: 4px;
        border-radius: 2px;
        background: rgba(255, 255, 255, 0.18);
        overflow: hidden;
      }
      .np-progress-fill {
        position: absolute;
        left: 0; top: 0; bottom: 0;
        background: var(--fnos-red);
        border-radius: 2px;
      }
    }
    /* 悬停细线 → 从底部升起的透明玻璃层，遮盖专辑图+歌词，内部放大进度条并显示时间、可拖动 */
    .np-progress-panel {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 0 12px;
      border-radius: inherit;
      background: rgba(18, 16, 24, 0.92);
      transform: translateY(110%);
      opacity: 0;
      transition: transform 0.3s cubic-bezier(0.22, 0.61, 0.36, 1), opacity 0.3s ease;
      pointer-events: none;
      cursor: default;
      z-index: 5;
      .np-time { font-size: 11px; color: var(--fnos-text-tertiary); min-width: 40px; text-align: center; }
      .np-slider { flex: 1; }
    }
    .np-progress-thin:hover ~ .np-progress-panel,
    .np-progress-panel:hover {
      transform: translateY(0);
      opacity: 1;
      pointer-events: auto;
    }
  }
  .player-center {
    flex: 1; min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    .player-controls { display: flex; align-items: center; justify-content: center; gap: 8px; white-space: nowrap; }
  }
  .player-right {
    display: flex; align-items: center; gap: 8px;
    flex-shrink: 0; justify-content: flex-end;
    /* 工具按钮（播放列表/添加歌单/我喜欢的音乐/音量）：无边框透明，hover 淡白
       这些裸 el-button circle 没有 .ctrl-btn 类，需单独去 global 默认边框+淡背景 */
    :deep(.el-button.is-circle:not(.play-btn):not(.el-button--primary)) {
      border: none !important;
      background: transparent !important;
      color: rgba(255, 255, 255, 0.85) !important;
      outline: none !important;
      box-shadow: none !important;
      &:hover, &:focus {
        background: rgba(255, 255, 255, 0.1) !important;
        color: #fff !important;
        outline: none !important;
        box-shadow: none !important;
      }
    }
    .vol-btn { color: var(--fnos-text-secondary); }
    .vol-btn.vol-active { color: var(--fnos-red); background: rgba(246, 44, 85, 0.12); }
  }
  .player-title-empty { color: var(--fnos-text-muted); }

  /* 较窄的桌面宽度下，流转播放按钮收起为纯图标，避免与下一首重叠 */
  @media (max-width: 1000px) {
    .peer-switch-btn {
      max-width: 38px; padding: 0; justify-content: center;
      .peer-switch-label, .peer-switch-arrow { display: none; }
    }
  }

  /* 音量弹出控制条 */
  .volume-popover-body {
    display: flex; align-items: center; gap: 10px;
    padding: 4px 2px;
    .vol-label { font-size: 12px; color: var(--fnos-text-secondary); white-space: nowrap; }
    .volume-pop-slider { flex: 1; }
  }
}

/* ===== Player switcher button ===== */
/* 与其他播放控件按钮一致：无边框透明，hover 淡白（去掉原矩形淡底色"框"） */
.peer-switch-btn {
  display: inline-flex; align-items: center; gap: 10px; /* 图标与名字间隔与切换弹层(peer-switcher-item gap:10px)一致 */
  max-width: 160px; padding: 0 10px; height: 30px;
  border: none !important;
  background: transparent !important;
  color: rgba(255, 255, 255, 0.85) !important;
  &:hover, &:focus {
    background: rgba(255, 255, 255, 0.1) !important;
    color: #fff !important;
  }
  .peer-switch-icon { font-size: 14px; }
  .peer-switch-label { font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100px; }
  .peer-switch-arrow { font-size: 10px; color: var(--fnos-text-tertiary); }
}

/* -- 通用 CSS tooltip：顶部显示，不干扰 popover 触发 -- */
[data-tip] { position: relative; }
[data-tip]::after {
  content: attr(data-tip);
  position: absolute; bottom: calc(100% + 6px); left: 50%; transform: translateX(-50%) scale(0.96);
  background: rgba(20, 20, 28, 0.92); color: #fff; font-size: 12px; line-height: 1;
  padding: 5px 9px; border-radius: 4px; white-space: nowrap;
  opacity: 0; visibility: hidden; pointer-events: none; transition: opacity .15s, transform .15s, visibility .15s;
  z-index: 1000; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
}
[data-tip]:hover::after { opacity: 1; visibility: visible; transform: translateX(-50%) translateY(0); }

/* ===== Transport control buttons ===== */
/* 所有可点击的播放控件按钮统一为无边框透明（对齐手机端默认 4 按钮），
   仅 hover 淡白反馈；主播放按钮与选中态保留红色实心 */
.ctrl-btn {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 0; min-width: 36px; width: 36px; height: 36px; min-height: 36px;
  border: none !important;
  background: transparent !important;
  color: rgba(255, 255, 255, 0.85) !important;
  &:hover, &:focus {
    background: rgba(255, 255, 255, 0.1) !important;
    color: #fff !important;
  }
}
.ctrl-btn .playback-icon { display: block; }
/* 学习音频:前进 15 秒图标左右翻转;倍速选择器常驻播放条 */
.flip-x { transform: scaleX(-1); }
.study-rate { width: 78px; margin-left: 2px; }
.study-rate :deep(.el-select__wrapper) { min-height: 28px; }
/* 主播放按钮：保留红色实心（无边框） */
.ctrl-btn.play-btn {
  width: 44px; height: 44px;
  min-width: 44px; min-height: 44px;
  background: var(--fnos-red) !important;
  border-color: var(--fnos-red) !important;
  box-shadow: 0 4px 16px rgba(246, 44, 85, 0.5);
}
/* 选中态（如播放模式/歌单面板激活）：保留红色实心提示 */
.ctrl-btn.el-button--primary {
  background: var(--fnos-red) !important;
  border-color: var(--fnos-red) !important;
  color: #fff !important;
  &:hover { background: var(--fnos-red-hover) !important; }
}
/* 音量按钮：同样无边框透明 */
.vol-btn.el-button {
  border: none !important;
  background: transparent !important;
  color: rgba(255, 255, 255, 0.85) !important;
  &:hover, &:focus { background: rgba(255, 255, 255, 0.1) !important; color: #fff !important; }
}
.vol-btn.vol-active.el-button {
  background: rgba(246, 44, 85, 0.12) !important;
  color: var(--fnos-red) !important;
}

/* ===== Queue panel ===== */
.queue-panel {
  /* 播放器已是悬浮药丸（bottom:18px height:84px，占底部约 102px）——
     队列面板底部避让播放条，不再贴底盖住播放条右端的控制按钮 */
  position: fixed; top: 112px; right: 0; bottom: 112px;
  width: 360px;
  background: rgba(31, 28, 42, 0.96);
  border-left: 1px solid rgba(255, 255, 255, 0.08);
  z-index: 200;
  box-shadow: -4px 0 24px rgba(0, 0, 0, 0.45);
  display: flex; flex-direction: column;
  color: var(--fnos-text-primary);
  .queue-hide-btn {
    position: absolute; top: 50%; left: 0; transform: translate(-50%, -50%);
    width: 26px; height: 48px; border-radius: 0 12px 12px 0;
    border: none; cursor: pointer; z-index: 5;
    background: rgba(31, 28, 42, 0.96);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-left: none;
    color: var(--fnos-text-secondary);
    display: flex; align-items: center; justify-content: center;
    box-shadow: 4px 0 12px rgba(0, 0, 0, 0.3);
    transition: color 0.18s, background 0.18s;
    &:hover { color: #fff; background: rgba(45, 41, 58, 0.98); }
  }
  .queue-header {
    display: flex; justify-content: space-between; align-items: center;
    padding: 18px 18px 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    font-weight: 600;
    color: var(--fnos-text-primary);
    .queue-actions .el-button { color: var(--fnos-text-secondary); border: none !important; background: transparent !important; }
    /* 移动端「收起」按钮仅手机显示；桌面端用左缘收起按钮 */
    .queue-collapse-mobile { display: none; }
  }
  .queue-list {
    flex: 1; overflow-y: auto; padding: 8px;
    .queue-item {
      display: flex; align-items: center; gap: 10px;
      padding: 8px; border-radius: 8px; cursor: pointer;
      color: var(--fnos-text-primary-dim);
      &:hover { background: rgba(255, 255, 255, 0.06); }
      &.active {
        background: linear-gradient(90deg, rgba(255, 197, 45, 0.22) 0%, rgba(255, 197, 45, 0.04) 100%);
        color: #ffc52d;
        .queue-artist { color: #ffc52d; opacity: 0.8; }
      }
      .queue-cover {
        position: relative; width: 40px; height: 40px;
        border-radius: 6px; overflow: hidden; flex-shrink: 0;
        img { width: 100%; height: 100%; object-fit: cover; }
        .queue-cover-ph {
          width: 100%; height: 100%;
          background: rgba(255, 255, 255, 0.06);
          display: flex; align-items: center; justify-content: center;
          color: rgba(255, 255, 255, 0.4);
        }
        .playing-indicator {
          position: absolute; inset: 0;
          background: rgba(0, 0, 0, 0.5);
          display: flex; align-items: center; justify-content: center;
          &::before {
            content: ''; width: 8px; height: 12px;
            background: linear-gradient(180deg, #ffc52d 0 33%, transparent 33% 66%, #ffc52d 66%);
            animation: eq 1s infinite;
          }
          &.paused::before { animation: none; opacity: 0.7; }
        }
      }
      .queue-info { flex: 1; min-width: 0;
        .queue-title { font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .queue-artist { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      }
      .queue-duration { font-size: 12px; color: var(--fnos-text-tertiary); }
      .queue-remove {
        opacity: 0; transition: opacity 0.2s;
        color: var(--fnos-text-tertiary) !important;
        &:hover { color: var(--fnos-red) !important; }
      }
      &:hover .queue-remove { opacity: 1; }
    }
    .queue-empty { text-align: center; color: var(--fnos-text-muted); padding: 40px 0; }
  }
}

/* 队列收起时右缘中部的展开按钮（独立于 .queue-panel，面板隐藏时仍显示） */
.queue-expand-btn {
  position: fixed; top: 50%; right: 0; transform: translateY(-50%);
  height: 48px; padding: 0 8px; border-radius: 12px 0 0 12px;
  border: 1px solid rgba(255, 255, 255, 0.08); border-right: none;
  background: rgba(31, 28, 42, 0.96); color: var(--fnos-text-secondary);
  cursor: pointer; z-index: 210; display: flex; align-items: center; gap: 6px;
  box-shadow: -4px 0 12px rgba(0, 0, 0, 0.3);
  transition: color 0.18s, background 0.18s;
  &:hover { color: #fff; background: rgba(45, 41, 58, 0.98); }
  .queue-expand-count { font-size: 12px; font-weight: 600; }
}

/* ===== Fullscreen play mode (FnOS-inspired aurora) ===== */
.play-mode {
  position: fixed; inset: 0; z-index: 300;
  background: linear-gradient(160deg, #1a1825 0%, #2d293a 40%, #14121b 100%);
  color: #fff; display: flex; flex-direction: column; overflow: hidden;
  .play-mode-bg {
    position: absolute; inset: 0;
    background:
      radial-gradient(ellipse 70% 50% at 30% 30%, rgba(246, 44, 85, 0.22), transparent 60%),
      radial-gradient(ellipse 60% 50% at 75% 70%, rgba(201, 52, 225, 0.18), transparent 60%),
      radial-gradient(ellipse 50% 40% at 50% 100%, rgba(27, 115, 251, 0.14), transparent 60%);
    pointer-events: none;
  }
  .play-mode-close {
    position: absolute; top: 20px; right: 24px; z-index: 10;
    background: rgba(255, 255, 255, 0.1); border: none; color: #fff;
    width: 44px; height: 44px; border-radius: 50%; cursor: pointer;
    display: flex; align-items: center; justify-content: center;
    transition: background 0.2s;
    &:hover { background: rgba(255, 255, 255, 0.2); }
  }
  .play-mode-body {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 120px;
    padding: 40px 80px;
    position: relative;
  }
  .pm-left {
    display: flex; flex-direction: column; align-items: center;
    width: 400px; flex-shrink: 0;
    .pm-disc {
      position: relative;
      width: 340px; height: 340px;
      border-radius: 50%; overflow: hidden;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(255, 255, 255, 0.06);
      .pm-disc-img { width: 100%; height: 100%; object-fit: cover; }
      .pm-disc-ph {
        width: 100%; height: 100%;
        background: #1a1a24;
        display: flex; align-items: center; justify-content: center;
        color: rgba(255, 255, 255, 0.3);
      }
      .pm-disc-hole {
        position: absolute; top: 50%; left: 50%;
        transform: translate(-50%, -50%);
        width: 44px; height: 44px;
        border-radius: 50%;
        background: #14121b;
        border: 4px solid rgba(255, 255, 255, 0.18);
      }
      &.spinning { animation: spin 20s linear infinite; }
    }
    .pm-song-title { margin-top: 28px; font-size: 22px; font-weight: 700; text-align: center; max-width: 380px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pm-song-artist { margin-top: 8px; font-size: 15px; color: rgba(255, 255, 255, 0.7); }
    .pm-song-album { margin-top: 4px; font-size: 13px; color: rgba(255, 255, 255, 0.4); }
  }
  .pm-right {
    width: 480px; height: 60vh; overflow-y: auto;
    display: flex; flex-direction: column; align-items: center;
    scrollbar-width: none; scroll-behavior: smooth;
    &::-webkit-scrollbar { display: none; }
    .pm-lyrics { width: 100%; display: flex; flex-direction: column; align-items: center; padding: 45% 0; }
    .pm-lyric-line {
      font-size: 15px;
      color: rgba(255, 255, 255, 0.35);
      padding: 10px 0; text-align: center; line-height: 1.6;
      transition: all 0.4s ease; cursor: default;
      &.active {
        color: var(--fnos-yellow);
        font-size: 21px;
        font-weight: 700;
        text-shadow: 0 0 24px rgba(248, 191, 40, 0.5);
      }
    }
    .pm-lyrics-empty { color: rgba(255, 255, 255, 0.3); font-size: 15px; padding: 60px 0; }
  }
  .play-mode-controls {
    padding: 24px 80px 40px;
    display: flex; flex-direction: column; align-items: center; gap: 12px;
    position: relative;
    .pm-progress {
      display: flex; align-items: center; gap: 12px;
      width: 100%; max-width: 700px;
      .time { font-size: 12px; color: rgba(255, 255, 255, 0.6); min-width: 40px; }
      .pm-slider { flex: 1; }
    }
    .pm-buttons {
      display: flex; align-items: center; gap: 16px;
      .pm-play-btn { width: 60px; height: 60px; min-width: 60px; min-height: 60px; background: var(--fnos-red) !important; border-color: var(--fnos-red) !important; box-shadow: 0 4px 24px rgba(246, 44, 85, 0.55); }
      .pm-nav-btn { width: 48px; height: 48px; min-width: 48px; min-height: 48px; }
    }
    .pm-extra {
      display: flex; align-items: center; justify-content: center; gap: 8px;
      margin-top: 2px;
      .pm-extra-label { font-size: 12px; color: rgba(255, 255, 255, 0.6); }
      .pm-rate { width: 92px; }
    }
  }
}

@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes eq { 0%, 100% { transform: scaleY(0.4); } 50% { transform: scaleY(1); } }

.slide-right-enter-active, .slide-right-leave-active { transition: transform var(--queue-slide-dur, 0.3s) cubic-bezier(0.22, 0.61, 0.36, 1), opacity 0.3s ease; }
.slide-right-enter-from, .slide-right-leave-to { transform: translateX(100%); opacity: 0; }
.fade-enter-active, .fade-leave-active { transition: opacity 0.3s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }

/* 页面切换过渡：keep-alive 下命中缓存是瞬时的，过渡只需轻量淡入淡出。
   去掉 translateY 位移以避免主线程重排/重绘，缩短时长减少切换体感延迟。 */
.page-enter-active,
.page-leave-active {
  transition: opacity 0.18s ease;
}
.page-enter-from,
.page-leave-to {
  opacity: 0;
}

/* 按钮/控件点击触感反馈 */
.ctrl-btn,
.mp-btn,
.mobile-hamburger {
  transition: transform 0.12s ease, background 0.2s ease;
  &:active { transform: scale(0.92); }
}
.play-btn,
.mp-play,
.mc-play,
.pm-play-btn {
  transition: transform 0.12s ease, box-shadow 0.2s ease;
  &:active { transform: scale(0.94); }
}

:deep(.el-slider__runway) { background: rgba(255, 255, 255, 0.18) !important; }
:deep(.el-slider__bar) { background: var(--fnos-red) !important; }
:deep(.el-slider__button) {
  border: 2px solid var(--fnos-red) !important;
  background: #fff !important;
}

/* 音量条:Windows 10 风格 —— 白色竖线贯穿轨道,悬停高亮
   (仅音量条,进度条 cslider/np-slider/pm-slider 保持白色圆点) */
.cvol-slider,
.volume-pop-slider {
  --el-slider-button-wrapper-offset: -11px; /* 28px 把手区垂直居中包裹 6px 轨道 */
  :deep(.el-slider__button) {
    width: 4px;
    height: 16px;
    border: none !important;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.85) !important;
    box-shadow: none !important;
    transition: background 0.18s ease, box-shadow 0.18s ease, transform 0.18s ease;
  }
  :deep(.el-slider__button-wrapper:hover),
  :deep(.el-slider__button-wrapper.dragging) {
    .el-slider__button {
      background: #fff !important;
      box-shadow: 0 0 8px rgba(255, 255, 255, 0.9) !important;
    }
  }
}

.play-mode :deep(.el-slider__runway) { background: rgba(255, 255, 255, 0.2) !important; }
.play-mode :deep(.el-slider__bar) { background: var(--fnos-red) !important; }
.play-mode :deep(.el-button) {
  border-color: transparent !important;
  color: #fff !important;
  background: transparent !important;   /* 播放模式面板按钮统一透明（无圆形淡白"外框"） */
  box-shadow: none !important;
  outline: none !important;
  &:hover { border-color: transparent !important; background: rgba(255, 255, 255, 0.1) !important; box-shadow: none !important; outline: none !important; }
}
.play-mode :deep(.el-button--primary) {
  background: var(--fnos-red) !important;
  border-color: var(--fnos-red) !important;
  box-shadow: 0 4px 16px rgba(246, 44, 85, 0.5);
  &:hover { background: var(--fnos-red-hover) !important; }
}

/* ===== Heart favorite button ===== */
/* 点亮的心形必须是红色。容器(.player-right/.mc-body/.play-mode)里高优先级的
   `color: … !important` 会强制按钮颜色，但按钮色只影响图标继承；这里直接给图标元素
   本体设色即可越过所有继承（MfIcon 根节点同时带本组件 scope，能命中） */
.fav-btn {
  display: inline-flex; align-items: center; justify-content: center;
  &.active { color: var(--fnos-red); }
  &.active .mf-icon { color: var(--fnos-red); }
  &.active:hover .mf-icon { color: var(--fnos-red-hover); }
}

/* ===== Add-to-playlist dialog ===== */
.playlist-dialog-song { font-size: 13px; color: var(--fnos-text-tertiary); margin-bottom: 12px; }
.playlist-search { margin-bottom: 10px; }
.playlist-count { margin-top: 6px; font-size: 12px; color: var(--fnos-text-tertiary); }
.playlist-list { max-height: 320px; overflow-y: auto; }
.playlist-item {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border-radius: 8px;
  cursor: pointer; transition: background 0.2s;
  &:hover { background: rgba(255, 255, 255, 0.06); }
  .pl-icon { font-size: 18px; color: var(--fnos-text-tertiary); }
  .pl-info {
    flex: 1;
    .pl-name { font-size: 14px; font-weight: 500; color: var(--fnos-text-primary); }
    .pl-meta { font-size: 12px; color: var(--fnos-text-tertiary); }
  }
}
.create-playlist-row {
  display: flex; gap: 8px;
  margin-top: 12px; padding-top: 12px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.empty-tip { text-align: center; color: var(--fnos-text-muted); font-size: 13px; padding: 20px 0; }

/* ============================================================
   Mobile (< 768px): drawer sidebar, compact player bar,
   stacked fullscreen play mode, full-width queue panel.
   ============================================================ */
@media (max-width: 768px) {
  .main-layout {
    grid-template-columns: 1fr;
    grid-template-rows: 1fr auto;
    height: 100dvh;   /* 动态视口高度，避免移动端地址栏导致底部被截断 */
  }

  /* --- Top bar --- */
  .mobile-header {
    display: flex; align-items: center; gap: 8px;
    height: 48px; padding: 0 12px; flex-shrink: 0;
    /* 移除 border-bottom —— 顶栏与下方内容是一整块连续画布 */
    background: rgba(24, 22, 34, 0.92);
    color: #fff; z-index: 500;
    border-bottom: none;
    grid-column: 1; grid-row: 1;
    align-self: flex-start;
    /* 与 .play-mode 的 fade(0.3s) 同步交叉淡化，避免 display:none 瞬切造成闪烁 */
    transition: opacity 0.3s ease, visibility 0.3s ease, transform 0.3s cubic-bezier(0.22, 0.61, 0.36, 1);
    /* 收起时整体滑出左侧完全隐藏（不残留） */
    &.mc-hidden {
      transform: translateX(-100%);
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
    }
    .mobile-hamburger {
      display: inline-flex; align-items: center; justify-content: center;
      width: 34px; height: 34px; border: none; border-radius: 6px;
      background: transparent; color: #fff; cursor: pointer;
      &:active { background: rgba(255, 255, 255, 0.15); }
    }
    .mobile-brand-logo { width: 26px; height: 26px; border-radius: 6px; }
    .mobile-brand { font-size: 16px; font-weight: 600; }
  }

  /* --- Drawer sidebar (out of flow on mobile) --- */
  .sidebar-overlay {
    display: block; position: fixed; inset: 0;
    background: rgba(0, 0, 0, 0.6);
    z-index: 590;
  }
  .sidebar.mobile {
    grid-column: auto; grid-row: auto;
    position: fixed; top: 0; left: 0; bottom: 0;
    width: min(280px, 82vw); z-index: 600;
    transform: translateX(-102%);   /* 完全滑出左侧（超出自身宽度，杜绝残留边条） */
    visibility: hidden;
    transition: transform 0.3s ease, visibility 0.3s;   /* 与 sidebar-overlay fade(0.3s) 时长对齐 */
    background: rgba(31, 28, 42, 0.98);
    border-right: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 0 18px 18px 0;
    box-shadow: 4px 0 24px rgba(0, 0, 0, 0.5);
    &.mobile-open { transform: translateX(0); visibility: visible; }
    &.collapsed { width: min(280px, 82vw); }
    /* 移动端侧边栏同样隐藏滚动条（含 Element Plus 内部滚动容器） */
    .sidebar-menu,
    :deep(.el-menu),
    :deep(.el-menu--popup) {
      scrollbar-width: none;
      -ms-overflow-style: none;
      &::-webkit-scrollbar { display: none; }
    }
  }

  /* --- Main content occupies full width --- */
  .main-content {
    grid-column: 1; grid-row: 1;
    /* mobile-header is grid-row 1 already and main-content overlaps it because
       mobile-header is in flow at top; we add padding to account for it. */
  }

  /* Desktop player bar hidden; mobile compact bar shown as floating pill */
  .player-bar { display: none; }
  .player-bar-mobile {
    /* 悬浮药丸 —— 退出 grid，贴底悬浮；内容从它后面透出来 */
    position: fixed;
    bottom: 12px;
    left: 12px;
    right: 12px;
    height: 64px;
    border-radius: 18px;
    background: rgba(18, 17, 26, 0.96);   /* 接近不透明：减少悬浮条与下方滚动内容的 alpha 混合，降低切标签/滚动时 surface 的逐帧合成开销 */
    border: 1px solid rgba(255, 255, 255, 0.08);
    /* 移除 border-top —— 播放器是悬浮的，不再是底栏 */
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);   /* 调轻大阴影：缩小模糊半径，降低该合成层的栅格/合成成本 */
    z-index: 520;   /* 始终在最前：高于内容页与顶栏(500)，低于弹窗层(queue 550 / sidebar 600 / playmode 700) */
    display: flex; align-items: center; gap: 8px;
    padding: 0 12px;
    /* 与 .play-mode 的 fade(0.3s) 同步交叉淡化，避免 display:none 瞬切造成闪烁 */
    transition: opacity 0.3s ease, visibility 0.3s ease;
    .mp-cover {
      width: 44px; height: 44px; border-radius: 8px; overflow: hidden; flex-shrink: 0;
      cursor: pointer;
      img { width: 100%; height: 100%; object-fit: cover; }
      .mp-cover-ph { width: 100%; height: 100%; background: rgba(255, 255, 255, 0.06); display: flex; align-items: center; justify-content: center; color: rgba(255, 255, 255, 0.4); }
    }
    .mp-info { flex: 1; min-width: 0; cursor: pointer;
      .mp-title { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .mp-artist { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .mp-lyric { color: var(--fnos-yellow); }
    }
    .mp-controls { display: flex; align-items: center; gap: 4px; flex-shrink: 0;
      .mp-btn {
        display: inline-flex; align-items: center; justify-content: center;
        width: 34px; height: 34px; border: none; border-radius: 50%;
        background: transparent; color: #fff; cursor: pointer;
        &:active { background: rgba(255, 255, 255, 0.1); }
        &.mp-play {
          background: var(--fnos-red); color: #fff;
          width: 42px; height: 42px;
          box-shadow: 0 4px 12px rgba(246, 44, 85, 0.5);
        }
        &.mp-more.active { color: var(--fnos-red); }
      }
    }
  }

  /* Mobile main-content (non-scrolling wrapper); main-scroll handles scroll + top padding */
  .main-content { padding-top: 0; }

  /* --- Main scroll container on mobile: account for mobile-header + floating player pill --- */
  .main-scroll { padding-top: 48px; padding-bottom: 88px; }

  /* --- Queue panel: 移动端改为与桌面一致的右侧抽屉 ---
     紧贴右缘、从右缘滑入展开；左侧让出空间露出页面。
     顶栏高 48px、悬浮播放条底部 12+64=76px。
     上场：面板上下各留 24px 空白（底部为播放条高度的 2 倍间距），不贴标题栏。
     z-index 550：高于播放条(520)/顶栏(500)，低于侧边栏(600)。 */
  .queue-panel {
    top: 72px;                    /* 顶栏(48)下方留 24px */
    left: auto; right: 0;
    width: min(240px, calc((100vw - 48px) * 2 / 3));  /* 缩至原来的三分之二 */
    height: auto; max-height: none;
    bottom: 100px;               /* 播放条(76)上方留 2×12px 间距 */
    border-radius: 0;
    border-left: 1px solid rgba(255, 255, 255, 0.08);
    z-index: 550;
    box-shadow: -4px 0 24px rgba(0, 0, 0, 0.5);
    .queue-hide-btn { display: flex; }                    /* 左缘中部收起按钮，同桌面 */
    .queue-collapse-mobile { display: none !important; }  /* 收起统一用左缘按钮 */
    .queue-duration { display: none; }                    /* 移动端隐藏时长 */
    .queue-hide-btn,
    .queue-hide-btn:hover {
      background: rgba(15, 14, 22, 0.82);                 /* 与播放控件一致 */
    }
  }
  /* 移动端展开按钮：背景/透明度与播放控件一致 */
  .queue-expand-btn,
  .queue-expand-btn:hover {
    background: rgba(15, 14, 22, 0.82);
  }

  /* --- Fullscreen play mode: stacked single column --- */
  .play-mode { overflow-y: auto; z-index: 700; }
  /* 播放模式打开时隐藏顶栏/播放条：用 opacity+visibility 过渡（与 play-mode
     的 fade 0.3s 同步交叉淡化），不再用 display:none 瞬切 —— 瞬切会让
     顶栏/播放条瞬间消失而 play-mode 还在半透明淡入，造成强烈闪烁。 */
  .mc-hidden {
    opacity: 0 !important;
    visibility: hidden !important;
    pointer-events: none !important;
  }
  .play-mode .play-mode-body {
    flex-direction: column; justify-content: flex-start;
    gap: 8px; padding: 20px 16px 6px;
    .pm-left { width: 100%;
      .pm-disc { width: min(200px, 56vw); height: min(200px, 56vw); }
      .pm-song-title { margin-top: 10px; font-size: 16px; max-width: 100%; }
      .pm-song-artist { font-size: 13px; margin-top: 4px; }
      .pm-song-album { font-size: 12px; }
    }
    .pm-right { width: 100%; height: min(200px, 24vh); min-height: 88px; }
    .pm-lyrics { padding: 30% 0; }
    .pm-lyric-line { font-size: 13px; padding: 6px 0; }
    .pm-lyric-line.active { font-size: 17px; }
  }
  .play-mode .play-mode-controls { padding: 6px 16px 14px; gap: 8px;
    .pm-progress { max-width: none; }
    .pm-buttons { gap: 12px;
      .pm-play-btn { width: 48px; height: 48px; min-width: 48px; min-height: 48px; }
      .pm-nav-btn { width: 40px; height: 40px; min-width: 40px; min-height: 40px; }
    }
  }
  .play-mode .play-mode-close { top: 12px; right: 12px; width: 38px; height: 38px; }

  /* Dialog paddings stay compact on phones */
  .create-playlist-row { flex-direction: column; align-items: stretch; }
  .create-playlist-row .el-button { margin-left: 0 !important; }
}
</style>

<!-- Non-scoped: el-popover teleports the popper to <body>, so scoped styles
     won't reach it. These rules style the player-switcher popup content. -->
<style lang="scss">
.peer-switcher-popover.el-popover.el-popper { padding: 0 !important; }
.peer-switcher { width: 100%; }
.peer-switcher-title { font-size: 13px; font-weight: 600; color: var(--fnos-text-primary); padding: 12px 14px 8px; }
.peer-switcher-list { max-height: 320px; overflow-y: auto; padding: 0 6px; }
.peer-switcher-item {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border-radius: 8px;
  cursor: pointer; transition: background 0.15s;
  color: var(--fnos-text-primary-dim);
  &:hover { background: rgba(255, 255, 255, 0.06); }
  &.managing { background: rgba(255, 255, 255, 0.08); }
  &.active {
    background: linear-gradient(90deg, rgba(246, 44, 85, 0.18) 0%, rgba(246, 44, 85, 0.04) 100%);
    .psi-name { color: var(--fnos-red); }
    .psi-icon { color: var(--fnos-red); }
  }
  &.unavailable { opacity: 0.55; }
  .psi-icon { font-size: 18px; color: var(--fnos-text-tertiary); flex-shrink: 0; }
  .psi-info { flex: 1; min-width: 0;
    .psi-name {
      font-size: 14px; font-weight: 500;
      display: flex; align-items: center; gap: 6px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .psi-offline {
      font-size: 11px; color: #fff;
      background: var(--fnos-text-muted); border-radius: 8px;
      padding: 0 6px;
    }
    .peer-kind-tag {
      font-size: 10px; color: var(--fnos-text-tertiary);
      border: 1px solid var(--fnos-text-tertiary);
      border-radius: 4px; padding: 0 4px; flex-shrink: 0;
      transform: scale(0.9);
    }
    .psi-meta {
      font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 2px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      .psi-playing-title { color: var(--fnos-green); font-weight: 500; }
    }
  }
  .psi-check { color: var(--fnos-red); font-size: 16px; flex-shrink: 0; }
  .psi-gcheck {
    flex-shrink: 0; width: 20px; height: 20px; border-radius: 50%;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 12px; cursor: pointer; user-select: none;
    border: 1.5px solid var(--fnos-border, #dcdfe6); color: transparent;
    transition: all .18s ease;
    &:hover { border-color: var(--fnos-red); }
    &.on { background: var(--fnos-red); border-color: var(--fnos-red); color: #fff; }
  }
}
.peer-switcher-empty { text-align: center; color: var(--fnos-text-muted); font-size: 13px; padding: 20px 0; }
.peer-switcher-scan {
  display: flex; justify-content: center;
  padding: 8px 12px; border-top: 1px solid rgba(255, 255, 255, 0.06);
  .el-button { width: 100%; }
}
.peer-switcher-tip { font-size: 11px; color: var(--fnos-text-muted); padding: 8px 14px 12px; line-height: 1.5; }

/* ===== Mobile "播放控制" drawer (同款侧边栏样式) ===== */
.controls-logo { justify-content: flex-start; }
.controls-scroll {
  flex: 1; overflow-y: auto; overflow-x: hidden;
  scrollbar-width: none; -ms-overflow-style: none;
  &::-webkit-scrollbar { display: none; }
  color: var(--fnos-text-primary-dim);
}
.csec {
  padding: 12px 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  &:last-child { border-bottom: none; }
}
.ctitle { font-size: 13px; font-weight: 600; color: var(--fnos-text-primary); margin-bottom: 8px; }
.controls-peer-list { max-height: 220px; overflow-y: auto; }
.controls-peer-item {
  display: flex; align-items: center; gap: 10px;
  padding: 8px; border-radius: 8px; cursor: pointer;
  &:hover { background: rgba(255, 255, 255, 0.06); }
  &.active {
    background: linear-gradient(90deg, rgba(246, 44, 85, 0.18) 0%, rgba(246, 44, 85, 0.04) 100%);
    .controls-peer-name { color: var(--fnos-red); }
    .controls-peer-icon { color: var(--fnos-red); }
  }
  &.unavailable { opacity: 0.55; }
  .controls-peer-icon { font-size: 18px; color: var(--fnos-text-tertiary); flex-shrink: 0; }
  .controls-peer-info { flex: 1; min-width: 0;
    .controls-peer-name {
      font-size: 14px; font-weight: 500; color: var(--fnos-text-primary);
      display: flex; align-items: center; gap: 6px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .controls-peer-offline { font-size: 11px; color: #fff; background: var(--fnos-text-muted); border-radius: 8px; padding: 0 6px; flex-shrink: 0; }
    .controls-peer-name .peer-kind-tag { font-size: 10px; color: var(--fnos-text-tertiary); border: 1px solid var(--fnos-text-tertiary); border-radius: 4px; padding: 0 4px; flex-shrink: 0; transform: scale(0.9); }
    .controls-peer-meta { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .controls-playing-title { color: var(--fnos-yellow); }
  }
  .controls-peer-check { color: var(--fnos-red); font-size: 16px; flex-shrink: 0; }
  .controls-peer-gcheck {
    flex-shrink: 0; width: 20px; height: 20px; border-radius: 50%;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 12px; cursor: pointer; user-select: none;
    border: 1.5px solid var(--fnos-border, #dcdfe6); color: transparent;
    transition: all .18s ease;
    &:hover { border-color: var(--fnos-red); }
    &.on { background: var(--fnos-red); border-color: var(--fnos-red); color: #fff; }
  }
  &.managing { background: var(--fnos-hover, rgba(0,0,0,.04)); }
}
.controls-peer-empty { text-align: center; color: var(--fnos-text-muted); font-size: 13px; padding: 16px 0; }
.controls-scan { padding-top: 8px;
  .el-button { width: 100%; }
}
.cprogress { display: flex; align-items: center; gap: 10px;
  .ctime { font-size: 12px; color: var(--fnos-text-tertiary); min-width: 36px; }
  .cslider { flex: 1; }
}
.cctrl { display: flex; align-items: center; justify-content: space-around; gap: 8px;
  .cplay {
    background: var(--fnos-red); border-color: var(--fnos-red); color: #fff;
    width: 48px; height: 48px;
    &:hover { background: var(--fnos-red-hover); border-color: var(--fnos-red-hover); }
  }
}
.ctools { display: flex; align-items: center; gap: 10px;
  .cvolume { flex: 1; display: flex; align-items: center; gap: 8px; margin-left: 4px;
    .cvol-label { font-size: 12px; color: var(--fnos-text-tertiary); white-space: nowrap; }
    .cvol-slider { flex: 1; }
  }
}
/* 按钮用透明描边圆角按钮，与播放控件观感一致 */
.csec .el-button { border-radius: 50%; }
.controls-scroll .el-button:not(.cplay) {
  border: none; background: transparent; color: rgba(255, 255, 255, 0.85);
  &:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
}

</style>

<style lang="scss">
/* 全局兜底：点亮的心形强制红色。
   容器（.player-right/.mc-body/.play-mode）里 `color: … !important` 只作用于按钮本身，
   此处直接给图标本体设色，优先级高于 MfIcon 的 `color: currentColor`，且不依赖 scope 属性。 */
.fav-btn.active .mf-icon { color: var(--fnos-red); }
.fav-btn.active:hover .mf-icon { color: var(--fnos-red-hover); }
</style>

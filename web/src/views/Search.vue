<template>
  <div class="search-page">
    <button class="back-btn" @click="$router.back()">
      <Icon icon="mdi:arrow-left" />
      返回
    </button>
    <div class="search-header">
      <div class="search-input-wrap">
        <Icon icon="mdi:magnify" class="search-icon" />
        <input
          ref="searchInput"
          v-model="query"
          class="search-input"
          placeholder="搜索歌曲、歌手、专辑，或粘贴链接（网易云 / QQ / Spotify / Apple Music / B站 / YouTube）..."
          @focus="historyOpen = searchHistoryEnabled"
          @blur="historyOpen = false"
          @keyup.enter="doSearch"
          autofocus
        />
        <button v-if="query" class="search-clear" @click="query = ''">
          <Icon icon="mdi:close-circle" />
        </button>
        <!-- Recent searches for this browser. mousedown.prevent keeps the input
             focused so blur doesn't close the list before the click lands. -->
        <div v-if="searchHistoryEnabled && historyOpen && historyEntries.length" class="history-dropdown">
          <div class="history-dropdown-head">
            <span>搜索历史</span>
            <button class="history-clear-btn" @mousedown.prevent @click="clearAllHistory">清空</button>
          </div>
          <div
            v-for="h in historyEntries"
            :key="`${h.platform}:${h.q}`"
            class="history-dropdown-item"
            @mousedown.prevent="applyHistory(h)"
          >
            <Icon icon="mdi:history" class="history-item-icon" />
            <span class="history-item-query">{{ h.q }}</span>
            <span class="platform-badge" :class="badgeClass(h.platform)">{{ badgeLabel(h.platform) }}</span>
            <button class="history-item-remove" @mousedown.prevent.stop="removeHistoryEntry(h)">
              <Icon icon="mdi:close" />
            </button>
          </div>
        </div>
      </div>

      <div v-if="detectedPlaylistLink" class="playlist-link-hint">
        <Icon icon="mdi:playlist-music" class="playlist-link-hint-icon" />
        <span class="playlist-link-hint-text">
          检测到
          <span class="platform-badge" :class="playlistHintBadgeClass(detectedPlaylistLink.platform)">
            {{ playlistHintPlatformLabel(detectedPlaylistLink.platform) }}
          </span>
          {{ detectedPlaylistLink.resourceLabel }}链接，按回车或点击解析预览
        </span>
        <button
          class="playlist-link-hint-btn"
          :disabled="playlistLinkLoading"
          @click="parsePlaylistLink(query.trim())"
        >
          {{ playlistLinkLoading ? '解析中...' : `解析${detectedPlaylistLink.resourceLabel || '链接'}` }}
        </button>
      </div>

      <div
        v-if="localAudioEnabled"
        class="local-upload"
        :class="{ dragging: isDragging, uploading }"
        @dragenter.prevent="isDragging = true"
        @dragover.prevent="isDragging = true"
        @dragleave.prevent="isDragging = false"
        @drop.prevent="handleDrop"
      >
        <Icon icon="mdi:tray-arrow-up" class="upload-icon" />
        <div class="upload-copy">
          <div class="upload-title">拖拽本地音频 / 视频到这里上传</div>
          <div class="upload-subtitle">音频支持 mp3、flac、wav、m4a、ogg、opus、aac、webm 等，视频支持 mp4、mov、avi、mkv、flv、wmv 等（只取其中的音轨播放）；上传后可直接播放或加入队列</div>
        </div>
        <button class="upload-btn" :disabled="uploading" @click="fileInput?.click()">
          {{ uploading ? '上传中...' : '选择文件' }}
        </button>
        <input
          ref="fileInput"
          class="file-input"
          type="file"
          multiple
          accept="audio/*,video/*,.mp3,.flac,.wav,.m4a,.aac,.ogg,.opus,.webm,.wma,.alac,.aiff,.ape,.mp4,.mov,.avi,.mkv,.flv,.wmv,.m4v,.mpg,.mpeg,.3gp,.ts,.m2ts,.ogv"
          @change="handleFileSelect"
        />
      </div>
      <div v-else class="local-upload disabled">
        <Icon icon="mdi:music-off" class="upload-icon" />
        <div class="upload-copy">
          <div class="upload-title">本地音频播放已关闭</div>
          <div class="upload-subtitle">管理员可在「设置 → 行为设置 → 本地音频播放」中开启。</div>
        </div>
      </div>
      <div v-if="uploadMessage" class="upload-message" :class="uploadMessageType">{{ uploadMessage }}</div>
    </div>

    <!-- 链接解析面板（支持 Apple Music / Spotify 及 网易云 / QQ / B站 / YouTube / 酷狗） -->
    <section v-if="playlistLinkLoading || playlistLinkError || appleMusicPlaylist || spotifyLinkData || nativeLinkPlaylist" class="am-panel">
      <div v-if="playlistLinkLoading" class="am-loading">
        <Icon icon="mdi:loading" class="spin" />
        正在解析链接...
      </div>

      <div v-else-if="playlistLinkError" class="am-error-box">
        <div class="am-error-text">
          <Icon icon="mdi:alert-circle-outline" class="am-error-icon" />
          <span>{{ playlistLinkError }}</span>
        </div>
        <button class="am-close-btn" @click="closePlaylistLinkPanel" title="关闭">
          <Icon icon="mdi:close" />
        </button>
      </div>

      <template v-else-if="appleMusicPlaylist">
        <div class="am-header">
          <CoverArt :url="appleMusicPlaylist.coverUrl" :size="120" :radius="12" :show-shadow="true" />
          <div class="am-meta">
            <div class="am-title-row">
              <span class="am-pill">
                Apple Music {{ appleMusicPlaylist.resourceType === 'album' ? '专辑' : appleMusicPlaylist.resourceType === 'song' ? '单曲' : '歌单' }}
              </span>
              <span v-if="appleMusicPlaylist.scope === 'library'" class="am-pill am-pill-private">资料库</span>
              <button class="am-close-btn" @click="closePlaylistLinkPanel" title="关闭面板">
                <Icon icon="mdi:close" />
              </button>
            </div>
            <h2 class="am-name">{{ appleMusicPlaylist.name }}</h2>
            <p v-if="appleMusicPlaylist.description" class="am-desc">{{ appleMusicPlaylist.description }}</p>
            <div class="am-stats">共 {{ appleMusicPlaylist.tracks.length }} 首 · 将自动匹配到已启用的国内音源播放</div>
            <div class="am-actions">
              <button
                v-if="canPlayAppleCollection"
                class="am-btn am-btn-primary"
                :disabled="appleMusicImporting || appleMusicPlaylist.tracks.length === 0"
                @click="importApplePlaylist('replace')"
              >
                <Icon :icon="appleMusicImportingMode === 'replace' ? 'mdi:loading' : 'mdi:play'" :class="{ spin: appleMusicImportingMode === 'replace' }" />
                {{
                  appleMusicImportingMode === 'replace'
                    ? '匹配开播中...'
                    : appleMusicPlaylist.resourceType === 'song'
                      ? '匹配并播放'
                      : '播放全部（自动匹配）'
                }}
              </button>
              <button
                v-if="canPlayAppleCollection"
                class="am-btn am-btn-secondary"
                :disabled="appleMusicImporting || appleMusicPlaylist.tracks.length === 0"
                @click="importApplePlaylist('append')"
              >
                <Icon :icon="appleMusicImportingMode === 'append' ? 'mdi:loading' : 'mdi:playlist-plus'" :class="{ spin: appleMusicImportingMode === 'append' }" />
                {{
                  appleMusicImportingMode === 'append'
                    ? '追加匹配中...'
                    : appleMusicPlaylist.resourceType === 'song'
                      ? '加入队列'
                      : '追加全部到队列'
                }}
              </button>
            </div>
          </div>
        </div>

        <div v-if="appleMusicPlaylist.tracks.length === 0" class="am-empty">
          {{ appleMusicPlaylist.resourceType === 'album' ? '该专辑暂无曲目' : appleMusicPlaylist.resourceType === 'song' ? '未找到该曲目' : '该歌单暂无曲目' }}
        </div>
        <div v-else class="am-track-list">
          <div
            v-for="(track, idx) in appleMusicPlaylist.tracks"
            :key="`${track.id}-${idx}`"
            class="am-track-row"
          >
            <span class="am-track-index">{{ idx + 1 }}</span>
            <CoverArt :url="track.coverUrl" :size="42" :radius="6" />
            <div class="am-track-info">
              <div class="am-track-name">{{ track.name }}</div>
              <div class="am-track-sub">
                <span>{{ track.artist }}</span>
                <span v-if="track.album" class="am-track-album"> · {{ track.album }}</span>
              </div>
            </div>
            <span class="am-track-duration">{{ formatAmDuration(track.duration) }}</span>
            <div class="am-track-actions">
              <button
                v-if="canPlayAppleTrack"
                class="am-icon-btn"
                :disabled="appleTrackBusyKey === `${track.id}-${idx}`"
                title="匹配并播放"
                @click="playAppleTrack(track, 'play', `${track.id}-${idx}`)"
              >
                <Icon :icon="appleTrackBusyKey === `${track.id}-${idx}` && appleTrackBusyAction === 'play' ? 'mdi:loading' : 'mdi:play'" :class="{ spin: appleTrackBusyKey === `${track.id}-${idx}` && appleTrackBusyAction === 'play' }" />
              </button>
              <button
                v-if="canPlayNextAppleTrack"
                class="am-icon-btn"
                :disabled="appleTrackBusyKey === `${track.id}-${idx}`"
                title="匹配并加入下一首"
                @click="playAppleTrack(track, 'playNext', `${track.id}-${idx}`)"
              >
                <Icon :icon="appleTrackBusyKey === `${track.id}-${idx}` && appleTrackBusyAction === 'playNext' ? 'mdi:loading' : 'mdi:playlist-play'" :class="{ spin: appleTrackBusyKey === `${track.id}-${idx}` && appleTrackBusyAction === 'playNext' }" />
              </button>
              <button
                v-if="canAddAppleTrack"
                class="am-icon-btn"
                :disabled="appleTrackBusyKey === `${track.id}-${idx}`"
                title="匹配并加入队列"
                @click="playAppleTrack(track, 'add', `${track.id}-${idx}`)"
              >
                <Icon :icon="appleTrackBusyKey === `${track.id}-${idx}` && appleTrackBusyAction === 'add' ? 'mdi:loading' : 'mdi:plus'" :class="{ spin: appleTrackBusyKey === `${track.id}-${idx}` && appleTrackBusyAction === 'add' }" />
              </button>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="spotifyLinkData">
        <div class="am-header">
          <CoverArt :url="spotifyLinkData.coverUrl" :size="120" :radius="12" :show-shadow="true" />
          <div class="am-meta">
            <div class="am-title-row">
              <span class="am-pill sp-pill">
                Spotify {{ spotifyLinkData.resourceType === 'album' ? '专辑' : spotifyLinkData.resourceType === 'track' ? '单曲' : '歌单' }}
              </span>
              <span
                class="am-pill"
                :class="spotifyLinkData.directPlayback ? 'sp-pill-direct' : 'sp-pill-fallback'"
              >
                {{ spotifyLinkData.directPlayback ? 'librespot 直接播放' : '自动匹配国内音源' }}
              </span>
              <button class="am-close-btn" @click="closePlaylistLinkPanel" title="关闭面板">
                <Icon icon="mdi:close" />
              </button>
            </div>
            <h2 class="am-name">{{ spotifyLinkData.name }}</h2>
            <p v-if="spotifyLinkData.description" class="am-desc">{{ spotifyLinkData.description }}</p>
            <div class="am-stats">
              共 {{ spotifyLinkData.tracks.length }} 首
              <template v-if="spotifyLinkData.directPlayback">
                · Spotify (librespot) 已就绪，将优先直接播放
              </template>
              <template v-else>
                · Spotify (librespot) 未启用或未就绪，将自动匹配到已启用的国内音源播放
              </template>
              <template v-if="spotifyLinkData.truncated">
                · 免 Key 公开页最多预览前 100 首（在设置中配置 Spotify Client ID/Secret 可解析最多 500 首）
              </template>
            </div>
            <div class="am-actions">
              <button
                v-if="canPlayAppleCollection"
                class="am-btn am-btn-primary"
                :disabled="spotifyImporting || spotifyLinkData.tracks.length === 0"
                @click="importSpotifyLink('replace')"
              >
                <Icon :icon="spotifyImportingMode === 'replace' ? 'mdi:loading' : 'mdi:play'" :class="{ spin: spotifyImportingMode === 'replace' }" />
                {{
                  spotifyImportingMode === 'replace'
                    ? (spotifyLinkData.directPlayback ? '加载播放中...' : '匹配开播中...')
                    : spotifyLinkData.resourceType === 'track'
                      ? (spotifyLinkData.directPlayback ? '直接播放' : '匹配并播放')
                      : (spotifyLinkData.directPlayback ? '播放全部（Spotify 直播）' : '播放全部（自动匹配）')
                }}
              </button>
              <button
                v-if="canPlayAppleCollection"
                class="am-btn am-btn-secondary"
                :disabled="spotifyImporting || spotifyLinkData.tracks.length === 0"
                @click="importSpotifyLink('append')"
              >
                <Icon :icon="spotifyImportingMode === 'append' ? 'mdi:loading' : 'mdi:playlist-plus'" :class="{ spin: spotifyImportingMode === 'append' }" />
                {{
                  spotifyImportingMode === 'append'
                    ? (spotifyLinkData.directPlayback ? '追加中...' : '追加匹配中...')
                    : spotifyLinkData.resourceType === 'track'
                      ? '加入队列'
                      : '追加全部到队列'
                }}
              </button>
            </div>
          </div>
        </div>

        <div v-if="spotifyLinkData.tracks.length === 0" class="am-empty">该链接暂无可解析曲目</div>
        <div v-else class="am-track-list">
          <div
            v-for="(track, idx) in spotifyLinkData.tracks"
            :key="`sp-${track.id}-${idx}`"
            class="am-track-row"
          >
            <span class="am-track-index">{{ idx + 1 }}</span>
            <CoverArt :url="track.coverUrl || spotifyLinkData.coverUrl" :size="42" :radius="6" />
            <div class="am-track-info">
              <div class="am-track-name">{{ track.name }}</div>
              <div class="am-track-sub">
                <span>{{ track.artist }}</span>
                <span v-if="track.album" class="am-track-album"> · {{ track.album }}</span>
              </div>
            </div>
            <span class="am-track-duration">{{ formatAmDuration(track.duration) }}</span>
            <div class="am-track-actions">
              <button
                v-if="canPlayAppleTrack"
                class="am-icon-btn"
                :disabled="spotifyTrackBusyKey === `sp-${track.id}-${idx}`"
                :title="spotifyLinkData.directPlayback ? 'Spotify 直接播放' : '匹配并播放'"
                @click="playSpotifyParsedTrack(track, 'play', `sp-${track.id}-${idx}`)"
              >
                <Icon :icon="spotifyTrackBusyKey === `sp-${track.id}-${idx}` && spotifyTrackBusyAction === 'play' ? 'mdi:loading' : 'mdi:play'" :class="{ spin: spotifyTrackBusyKey === `sp-${track.id}-${idx}` && spotifyTrackBusyAction === 'play' }" />
              </button>
              <button
                v-if="canPlayNextAppleTrack"
                class="am-icon-btn"
                :disabled="spotifyTrackBusyKey === `sp-${track.id}-${idx}`"
                :title="spotifyLinkData.directPlayback ? 'Spotify 加入下一首' : '匹配并加入下一首'"
                @click="playSpotifyParsedTrack(track, 'playNext', `sp-${track.id}-${idx}`)"
              >
                <Icon :icon="spotifyTrackBusyKey === `sp-${track.id}-${idx}` && spotifyTrackBusyAction === 'playNext' ? 'mdi:loading' : 'mdi:playlist-play'" :class="{ spin: spotifyTrackBusyKey === `sp-${track.id}-${idx}` && spotifyTrackBusyAction === 'playNext' }" />
              </button>
              <button
                v-if="canAddAppleTrack"
                class="am-icon-btn"
                :disabled="spotifyTrackBusyKey === `sp-${track.id}-${idx}`"
                :title="spotifyLinkData.directPlayback ? 'Spotify 加入队列' : '匹配并加入队列'"
                @click="playSpotifyParsedTrack(track, 'add', `sp-${track.id}-${idx}`)"
              >
                <Icon :icon="spotifyTrackBusyKey === `sp-${track.id}-${idx}` && spotifyTrackBusyAction === 'add' ? 'mdi:loading' : 'mdi:plus'" :class="{ spin: spotifyTrackBusyKey === `sp-${track.id}-${idx}` && spotifyTrackBusyAction === 'add' }" />
              </button>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="nativeLinkPlaylist">
        <div class="am-header">
          <CoverArt :url="nativeLinkPlaylist.coverUrl" :size="120" :radius="12" :show-shadow="true" />
          <div class="am-meta">
            <div class="am-title-row">
              <span class="platform-badge" :class="badgeClass(nativeLinkPlaylist.platform)">
                {{ playlistHintPlatformLabel(nativeLinkPlaylist.platform) }}
              </span>
              <span class="am-native-tag">
                {{
                  nativeLinkPlaylist.resourceType === 'video'
                    ? (nativeLinkPlaylist.songs.length > 1 ? '多P视频' : '视频链接')
                    : '歌单链接'
                }}
              </span>
              <button class="am-close-btn" @click="closePlaylistLinkPanel" title="关闭面板">
                <Icon icon="mdi:close" />
              </button>
            </div>
            <h2 class="am-name">{{ nativeLinkPlaylist.name }}</h2>
            <p v-if="nativeLinkPlaylist.description" class="am-desc">{{ nativeLinkPlaylist.description }}</p>
            <div class="am-stats">
              {{
                nativeLinkPlaylist.resourceType === 'video'
                  ? (nativeLinkPlaylist.songs.length > 1 ? `共 ${nativeLinkPlaylist.songs.length} 个分P` : '哔哩哔哩视频')
                  : `共 ${nativeLinkPlaylist.songs.length} 首歌曲`
              }}
            </div>
            <div class="am-actions">
              <template v-if="nativeLinkPlaylist.resourceType === 'video' && nativeLinkPlaylist.songs.length === 1">
                <button
                  v-if="canPlayAppleTrack"
                  class="am-btn am-btn-primary"
                  @click="store.playSong(nativeLinkPlaylist.songs[0], true)"
                >
                  <Icon icon="mdi:play" />
                  立即播放
                </button>
                <button
                  v-if="canPlayNextAppleTrack"
                  class="am-btn am-btn-secondary"
                  @click="store.playNextSong(nativeLinkPlaylist.songs[0], true)"
                >
                  <Icon icon="mdi:playlist-play" />
                  加入下一首
                </button>
                <button
                  v-if="canAddAppleTrack"
                  class="am-btn am-btn-secondary"
                  @click="store.addSong(nativeLinkPlaylist.songs[0], true)"
                >
                  <Icon icon="mdi:plus" />
                  加入队列
                </button>
              </template>
              <template v-else>
                <button
                  v-if="canPlayAppleCollection"
                  class="am-btn am-btn-primary"
                  :disabled="nativePlaylistBusy || nativeLinkPlaylist.songs.length === 0"
                  @click="playNativeLinkPlaylist('replace')"
                >
                  <Icon :icon="nativePlaylistBusyMode === 'replace' ? 'mdi:loading' : 'mdi:play'" :class="{ spin: nativePlaylistBusyMode === 'replace' }" />
                  {{ nativePlaylistBusyMode === 'replace' ? '加载中...' : '播放全部' }}
                </button>
                <button
                  v-if="canPlayAppleCollection"
                  class="am-btn am-btn-secondary"
                  :disabled="nativePlaylistBusy || nativeLinkPlaylist.songs.length === 0"
                  @click="playNativeLinkPlaylist('append')"
                >
                  <Icon :icon="nativePlaylistBusyMode === 'append' ? 'mdi:loading' : 'mdi:playlist-plus'" :class="{ spin: nativePlaylistBusyMode === 'append' }" />
                  {{ nativePlaylistBusyMode === 'append' ? '追加中...' : '追加全部到队列' }}
                </button>
              </template>
              <button
                v-if="nativeLinkPlaylist.resourceType !== 'video' && !session.isGuest.value"
                class="am-btn am-btn-secondary"
                :class="{ 'am-btn-favorited': isFav(nativeLinkPlaylist) }"
                @click="toggleFavPlaylist(nativeLinkPlaylist)"
              >
                <Icon :icon="isFav(nativeLinkPlaylist) ? 'mdi:heart' : 'mdi:heart-outline'" />
                {{ isFav(nativeLinkPlaylist) ? '已收藏' : '收藏' }}
              </button>
              <router-link
                v-if="nativeLinkPlaylist.resourceType !== 'video'"
                class="am-btn am-btn-secondary am-btn-link"
                :to="`/playlist/${encodeURIComponent(nativeLinkPlaylist.id)}?platform=${nativeLinkPlaylist.platform}`"
              >
                <Icon icon="mdi:open-in-new" />
                歌单页
              </router-link>
            </div>
          </div>
        </div>

        <div v-if="nativeLinkPlaylist.songs.length === 0" class="am-empty">
          {{ nativeLinkPlaylist.resourceType === 'video' ? '未找到可播放视频' : '该歌单暂无曲目' }}
        </div>
        <div v-else class="am-track-list">
          <SongCard
            v-for="(song, idx) in nativeLinkPlaylist.songs"
            :key="`${song.platform}-${song.id}-${idx}`"
            :song="song"
            :index="idx + 1"
            :active="store.currentSong?.id === song.id"
            @play="store.playSong(song, nativeLinkPlaylist.resourceType === 'video')"
            @playNext="store.playNextSong(song, nativeLinkPlaylist.resourceType === 'video')"
            @add="store.addSong(song, nativeLinkPlaylist.resourceType === 'video')"
          />
        </div>
      </template>
    </section>

    <!-- 用户搜索后，始终展示音源栏以便随时切换音源 -->
    <template v-if="searched">
      <div class="source-bar">
        <button
          v-if="sourceEnabled('jellyfin')"
          class="source-btn"
          :class="{ active: selectedSource === 'jellyfin' }"
          @click="selectedSource = 'jellyfin'"
        >Jellyfin</button>
        <button
          v-if="sourceEnabled('subsonic')"
          class="source-btn"
          :class="{ active: selectedSource === 'subsonic' }"
          @click="selectedSource = 'subsonic'"
        >Subsonic</button>
        <button
          v-if="sourceEnabled('netease')"
          class="source-btn"
          :class="{ active: selectedSource === 'netease' }"
          @click="selectedSource = 'netease'"
        >网易云</button>
        <button
          v-if="sourceEnabled('qq')"
          class="source-btn"
          :class="{ active: selectedSource === 'qq' }"
          @click="selectedSource = 'qq'"
        >QQ</button>
        <button
          v-if="sourceEnabled('bilibili')"
          class="source-btn"
          :class="{ active: selectedSource === 'bilibili' }"
          @click="selectedSource = 'bilibili'"
        >B站</button>
        <button
          v-if="sourceEnabled('kugou')"
          class="source-btn"
          :class="{ active: selectedSource === 'kugou' }"
          @click="selectedSource = 'kugou'"
        >酷狗</button>
        <button
          v-if="localAudioEnabled"
          class="source-btn"
          :class="{ active: selectedSource === 'local' }"
          @click="selectedSource = 'local'"
        >本地</button>
      </div>

      <div v-if="loading" class="loading">搜索中...</div>

      <template v-else-if="hasCurrentResults">

      <!-- Artist row: inline above the tabs, Apple Music style. Only netease/qq/subsonic
           model artists, so the other sources have nothing to show here. -->
      <section v-if="filteredArtists.length" class="artist-row">
        <router-link
          v-for="ar in filteredArtists"
          :key="`${ar.platform}-${ar.id}`"
          :to="`/artist/${encodeURIComponent(ar.id)}?platform=${ar.platform}`"
          class="artist-card"
        >
          <img
            v-if="ar.avatarUrl"
            class="artist-avatar"
            :src="ar.avatarUrl"
            :alt="ar.name"
            loading="lazy"
            referrerpolicy="no-referrer"
          />
          <div v-else class="artist-avatar artist-avatar-fallback">
            <Icon icon="mdi:account-music" />
          </div>
          <div class="artist-card-name">{{ ar.name }}</div>
          <div v-if="ar.songCount" class="artist-card-sub">{{ ar.songCount }} 首歌</div>
        </router-link>
      </section>

      <div class="tab-bar">
        <button
          class="tab"
          :class="{ active: activeTab === 'songs' }"
          @click="activeTab = 'songs'"
        >
          单曲<span class="tab-count">{{ filteredSongs.length }}</span>
        </button>
        <button
          v-if="selectedSource !== 'bilibili' && selectedSource !== 'local' && selectedSource !== 'kugou'"
          class="tab"
          :class="{ active: activeTab === 'albums' }"
          @click="activeTab = 'albums'"
        >
          专辑<span class="tab-count">{{ filteredAlbums.length }}</span>
        </button>
        <button
          v-if="selectedSource !== 'bilibili' && selectedSource !== 'local' && selectedSource !== 'kugou'"
          class="tab"
          :class="{ active: activeTab === 'playlists' }"
          @click="activeTab = 'playlists'"
        >
          歌单<span class="tab-count">{{ filteredPlaylists.length }}</span>
        </button>
      </div>

      <section v-if="activeTab === 'albums' && filteredAlbums.length" class="result-section">
        <div class="card-grid">
          <router-link
            v-for="al in filteredAlbums"
            :key="`${al.platform}-${al.id}`"
            :to="`/album/${encodeURIComponent(al.id)}?platform=${al.platform}`"
            class="card hover-scale"
          >
            <CoverArt :url="al.coverUrl" :size="160" :radius="10" :show-shadow="true" />
            <div class="card-name">
              {{ al.name }}
              <span class="platform-badge" :class="badgeClass(al.platform)">{{ badgeLabel(al.platform) }}</span>
            </div>
            <div class="card-sub">{{ al.artist }}</div>
          </router-link>
        </div>
      </section>

      <section v-if="activeTab === 'playlists' && filteredPlaylists.length" class="result-section">
        <div class="card-grid">
          <router-link
            v-for="pl in filteredPlaylists"
            :key="`${pl.platform}-${pl.id}`"
            :to="`/playlist/${encodeURIComponent(pl.id)}?platform=${pl.platform}`"
            class="card hover-scale"
          >
            <CoverArt :url="pl.coverUrl" :size="160" :radius="10" :show-shadow="true" />
            <button
              class="fav-badge"
              :class="{ favorited: isFav(pl) }"
              @click.prevent.stop="toggleFavPlaylist(pl)"
            >
              <Icon :icon="isFav(pl) ? 'mdi:heart' : 'mdi:heart-outline'" />
            </button>
            <div class="card-name">
              {{ pl.name }}
              <span class="platform-badge" :class="badgeClass(pl.platform)">{{ badgeLabel(pl.platform) }}</span>
            </div>
          </router-link>
        </div>
      </section>

      <section v-if="activeTab === 'songs' && filteredSongs.length" class="result-section">
        <SongCard
          v-for="(song, i) in filteredSongs"
          :key="`${song.platform}-${song.id}`"
          :song="song"
          :index="i + 1"
          :active="store.currentSong?.id === song.id"
          @play="store.playSong(song)"
          @playNext="store.playNextSong(song)"
          @add="store.addSong(song)"
        />
      </section>

      <div v-if="showLoadMore" class="load-more-wrap">
        <button class="load-more-btn" :disabled="currentLoadingMore" @click="loadMore">
          <Icon v-if="currentLoadingMore" icon="mdi:loading" class="spin" />
          {{ currentLoadingMore ? '加载中...' : '加载更多' }}
        </button>
      </div>
      </template>

      <div v-else class="empty">未找到相关结果</div>
    </template>

    <div v-else class="search-intro">
      <template v-if="searchHistoryEnabled && historyEntries.length">
        <div class="history-tags-title">最近搜索</div>
        <div class="history-tags">
          <button
            v-for="h in historyEntries"
            :key="`tag-${h.platform}:${h.q}`"
            class="history-tag"
            @click="applyHistory(h)"
          >
            <Icon icon="mdi:history" />
            {{ h.q }}
          </button>
        </div>
      </template>
      <div v-else class="search-intro-text">搜索歌曲、歌手或专辑，歌手支持专属页面</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Icon } from '@iconify/vue';
import axios from 'axios';
import { usePlayerStore } from '../stores/player.js';
import type { Song } from '../stores/player.js';
import { useSession } from '../composables/useSession.js';
import SongCard from '../components/SongCard.vue';
import CoverArt from '../components/CoverArt.vue';
import { mergeDedup, hasMore, nextOffset } from './searchPagination.js';
import {
  clearStoredHistory,
  loadHistory,
  pushHistory,
  removeHistory,
  saveHistory,
  type SearchHistoryEntry,
} from './searchHistory.js';

const PAGE_SIZE = 20;

const store = usePlayerStore();
const session = useSession();
const route = useRoute();
const router = useRouter();

const SOURCE_STORAGE_KEY = 'search-source';

type SearchSource = 'jellyfin' | 'subsonic' | 'netease' | 'qq' | 'bilibili' | 'local' | 'kugou';

const SEARCH_SOURCES: SearchSource[] = ['jellyfin', 'subsonic', 'netease', 'qq', 'bilibili', 'local', 'kugou'];

function loadSource(): SearchSource {
  try {
    const stored = localStorage.getItem(SOURCE_STORAGE_KEY);
    if (SEARCH_SOURCES.includes(stored as SearchSource)) return stored as SearchSource;
  } catch { /* localStorage blocked */ }
  return 'netease';
}

type TabType = 'songs' | 'albums' | 'playlists';

const query = ref((route.query.q as string) || '');
const activeTab = ref<TabType>('songs');
const selectedSource = ref<SearchSource>(loadSource());

interface Album { id: string; name: string; artist: string; coverUrl: string; songCount?: number; platform: string; }
interface Playlist { id: string; name: string; coverUrl: string; songCount?: number; platform: string; }
interface Artist { id: string; name: string; avatarUrl: string; platform: string; songCount?: number; albumCount?: number; }
interface AppleMusicTrackItem { id: string; name: string; artist: string; album: string; duration: number; coverUrl: string; isrc?: string; }
interface AppleMusicPlaylistPreview {
  id: string;
  name: string;
  description: string;
  coverUrl: string;
  songCount: number;
  storefront: string;
  scope: 'catalog' | 'library';
  resourceType?: 'playlist' | 'album' | 'song';
  tracks: AppleMusicTrackItem[];
}

interface NativePlaylistPreview {
  id: string;
  name: string;
  description: string;
  coverUrl: string;
  songCount: number;
  platform: string;
  resourceType?: 'playlist' | 'video';
  songs: Song[];
}

interface SpotifyLinkPreview {
  id: string;
  url: string;
  name: string;
  description: string;
  coverUrl: string;
  songCount: number;
  directPlayback: boolean;
  resourceType: 'playlist' | 'album' | 'track';
  source: 'webapi' | 'embed';
  truncated: boolean;
  tracks: AppleMusicTrackItem[];
}

type DetectedPlaylistPlatform = 'applemusic' | 'spotify' | 'netease' | 'qq' | 'bilibili' | 'youtube' | 'kugou';

const appleMusicUrl = ref('');
const playlistLinkLoading = ref(false);
const playlistLinkError = ref('');
const appleMusicPlaylist = ref<AppleMusicPlaylistPreview | null>(null);
const spotifyLinkData = ref<SpotifyLinkPreview | null>(null);
const nativeLinkPlaylist = ref<NativePlaylistPreview | null>(null);
const appleMusicImporting = ref(false);
const appleMusicImportingMode = ref<'replace' | 'append' | null>(null);
const spotifyImporting = ref(false);
const spotifyImportingMode = ref<'replace' | 'append' | null>(null);
const spotifyTrackBusyKey = ref<string | null>(null);
const spotifyTrackBusyAction = ref<'play' | 'playNext' | 'add' | null>(null);
const nativePlaylistBusy = ref(false);
const nativePlaylistBusyMode = ref<'replace' | 'append' | null>(null);
const appleTrackBusyKey = ref<string | null>(null);
const appleTrackBusyAction = ref<'play' | 'playNext' | 'add' | null>(null);

const canPlayAppleCollection = computed(
  () => session.can('player.control') || session.guestCan('playCollection'),
);
const canPlayAppleTrack = computed(
  () => session.can('player.control') || session.guestCan('playNow'),
);
const canPlayNextAppleTrack = computed(
  () => session.can('player.control') || session.guestCan('playNext'),
);
const canAddAppleTrack = computed(
  () => session.can('player.queue') || session.guestCan('addToQueue'),
);

function detectPlaylistLink(input: string): { platform: DetectedPlaylistPlatform; resourceLabel: string } | null {
  const q = (input ?? '').replace(/\[\/?url(?:=[^\]]*)?\]/gi, ' ').trim();
  if (!q) return null;
  if (/https?:\/\/(?:(?:beta|classical)\.)?music\.apple\.com\/(?:[a-z]{2}\/(?:playlist|library\/playlist)|library\/playlist)\//i.test(q)) {
    return { platform: 'applemusic', resourceLabel: '歌单' };
  }
  const amAlbumMatch = /https?:\/\/(?:(?:beta|classical)\.)?music\.apple\.com\/[a-z]{2}\/album\/(?:[^/\s?#]+\/)?\d+(?:\?([^#\s[\]]*))?/i.exec(q);
  if (amAlbumMatch) {
    const hasTrackId = /(?:^|&)i=\d+(?:&|$)/.test(amAlbumMatch[1] ?? '');
    return { platform: 'applemusic', resourceLabel: hasTrackId ? '单曲' : '专辑' };
  }
  const spUrlMatch = /https?:\/\/(?:open|play)\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(?:user\/[^/\s]+\/)?(playlist|album|track)\/[0-9A-Za-z]{16,32}/i.exec(q);
  if (spUrlMatch) {
    const kind = spUrlMatch[1].toLowerCase();
    return {
      platform: 'spotify',
      resourceLabel: kind === 'album' ? '专辑' : kind === 'track' ? '单曲' : '歌单',
    };
  }
  const spUriMatch = /\bspotify:(?:user:[^:\s]+:)?(playlist|album|track):[0-9A-Za-z]{16,32}\b/i.exec(q);
  if (spUriMatch) {
    const kind = spUriMatch[1].toLowerCase();
    return {
      platform: 'spotify',
      resourceLabel: kind === 'album' ? '专辑' : kind === 'track' ? '单曲' : '歌单',
    };
  }
  if (/https?:\/\/(?:spotify\.link|spoti\.fi)\/[0-9A-Za-z_-]+/i.test(q)) {
    return { platform: 'spotify', resourceLabel: '分享' };
  }
  if (
    (/music\.163\.com/i.test(q) && /playlist/i.test(q) && (/[?&#/]id=\d+/.test(q) || /\/playlist\/\d+/.test(q))) ||
    /https?:\/\/163cn\.(?:tv|link)\/[0-9A-Za-z]+/i.test(q)
  ) {
    return { platform: 'netease', resourceLabel: '歌单' };
  }
  if (
    (/y\.qq\.com/i.test(q) && (/\/playlist\/\d+/.test(q) || /[?&](?:id|disstid)=\d+/.test(q) || /taoge/i.test(q))) ||
    /https?:\/\/c\d*\.y\.qq\.com\/base\/fcgi-bin\/u\?__=[0-9A-Za-z]+/i.test(q)
  ) {
    return { platform: 'qq', resourceLabel: '歌单' };
  }
  if (
    /bilibili\.com/i.test(q) &&
    (
      /\/favlist\b[^#\s]*[?&]fid=\d+/i.test(q) ||
      /\/medialist\/(?:detail|play)\/ml\d+/i.test(q) ||
      /\/list\/ml\d+/i.test(q)
    )
  ) {
    return { platform: 'bilibili', resourceLabel: '歌单' };
  }
  if (
    (/bilibili\.com/i.test(q) && /\/video\/(?:BV[0-9A-Za-z]{8,12}|av\d+)/i.test(q)) ||
    /^BV[0-9A-Za-z]{8,12}(?:\?p=\d+)?$/i.test(q)
  ) {
    return { platform: 'bilibili', resourceLabel: '视频' };
  }
  if (/https?:\/\/b23\.tv\/[0-9A-Za-z_-]+/i.test(q)) {
    return { platform: 'bilibili', resourceLabel: '分享' };
  }
  if (/(?:youtube\.com|youtu\.be)/i.test(q) && /[?&]list=[\w-]+/.test(q)) {
    return { platform: 'youtube', resourceLabel: '歌单' };
  }
  if (/kugou\.com/i.test(q) && /(?:[?&](?:global_collection_id|gcid)=|\/)collection_[\w-]+/i.test(q)) {
    return { platform: 'kugou', resourceLabel: '歌单' };
  }
  return null;
}

const detectedPlaylistLink = computed(() => detectPlaylistLink(query.value));

function playlistHintPlatformLabel(platform: string): string {
  if (platform === 'applemusic') return 'Apple Music';
  if (platform === 'spotify') return 'Spotify';
  if (platform === 'netease') return '网易云音乐';
  if (platform === 'qq') return 'QQ 音乐';
  if (platform === 'bilibili') return '哔哩哔哩';
  if (platform === 'youtube') return 'YouTube';
  if (platform === 'kugou') return '酷狗音乐';
  return platform;
}

function playlistHintBadgeClass(platform: string): string {
  if (platform === 'applemusic') return 'badge-applemusic';
  if (platform === 'spotify') return 'badge-spotify';
  return badgeClass(platform);
}

function formatAmDuration(sec: number): string {
  if (!sec || sec <= 0) return '--:--';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function closePlaylistLinkPanel() {
  appleMusicPlaylist.value = null;
  spotifyLinkData.value = null;
  nativeLinkPlaylist.value = null;
  playlistLinkError.value = '';
  appleMusicUrl.value = '';
}

async function parsePlaylistLink(rawUrl: string) {
  historyOpen.value = false;
  playlistLinkLoading.value = true;
  playlistLinkError.value = '';
  appleMusicPlaylist.value = null;
  spotifyLinkData.value = null;
  nativeLinkPlaylist.value = null;
  appleMusicUrl.value = rawUrl;
  try {
    const res = await axios.post('/api/music/playlist/parse-url', { url: rawUrl });
    if (res.data?.kind === 'applemusic' && res.data?.playlist) {
      appleMusicPlaylist.value = {
        ...res.data.playlist,
        resourceType: res.data.resourceType || res.data.playlist.resourceType || 'playlist',
      };
    } else if (res.data?.kind === 'spotify' && res.data?.playlist) {
      spotifyLinkData.value = {
        ...res.data.playlist,
        url: res.data.url || rawUrl,
        directPlayback: Boolean(res.data.directPlayback),
        resourceType: res.data.resourceType || 'playlist',
        source: res.data.source || 'embed',
        truncated: Boolean(res.data.playlist.truncated),
      };
    } else if (res.data?.kind === 'native' && res.data?.playlist) {
      nativeLinkPlaylist.value = {
        ...res.data.playlist,
        resourceType: res.data.resourceType === 'video' ? 'video' : 'playlist',
      };
    } else {
      playlistLinkError.value = '未能解析出有效曲目数据';
    }
  } catch (err: any) {
    playlistLinkError.value = err?.response?.data?.error || '链接解析失败，请稍后重试';
  } finally {
    playlistLinkLoading.value = false;
  }
}

async function importSpotifyLink(mode: 'replace' | 'append') {
  const data = spotifyLinkData.value;
  if (!data || spotifyImporting.value) return;
  const botId = await store.ensureActiveBot();
  if (!botId) {
    store.notify('请先连接一个音乐机器人', 'error');
    return;
  }
  spotifyImporting.value = true;
  spotifyImportingMode.value = mode;
  const hint = data.directPlayback
    ? (mode === 'replace' ? '正在通过 Spotify 直接播放...' : '正在追加 Spotify 曲目到队列...')
    : (mode === 'replace' ? '正在匹配并播放 Spotify 曲目...' : '正在匹配并追加 Spotify 曲目...');
  store.notify(hint, 'info');
  try {
    const res = await axios.post(`/api/player/${botId}/spotify/play-url`, {
      url: data.url || appleMusicUrl.value,
      mode,
    });
    const ok = res.data?.ok !== false;
    store.notify(res.data?.message || (ok ? '已开始播放 Spotify 内容' : '导入失败'), ok ? 'success' : 'error');
    if (ok) {
      store.fetchQueue();
    }
  } catch (err: any) {
    store.notify(err?.response?.data?.error || '导入 Spotify 链接失败', 'error');
  } finally {
    spotifyImporting.value = false;
    spotifyImportingMode.value = null;
  }
}

async function playSpotifyParsedTrack(track: AppleMusicTrackItem, action: 'play' | 'playNext' | 'add', key: string) {
  if (spotifyTrackBusyKey.value) return;
  const botId = await store.ensureActiveBot();
  if (!botId) {
    store.notify('请先连接一个音乐机器人', 'error');
    return;
  }
  spotifyTrackBusyKey.value = key;
  spotifyTrackBusyAction.value = action;
  const direct = spotifyLinkData.value?.directPlayback === true;
  const actionHint = action === 'play' ? '播放' : action === 'playNext' ? '加入下一首' : '加入队列';
  store.notify(direct ? `正在通过 Spotify ${actionHint}「${track.name}」...` : `正在匹配「${track.name}」并${actionHint}...`, 'info');
  try {
    const res = await axios.post(`/api/player/${botId}/spotify/play-track`, {
      track,
      action,
    });
    const ok = res.data?.ok === true;
    store.notify(res.data?.message || (ok ? `已${actionHint}：${track.name}` : '未找到可播放曲目'), ok ? 'success' : 'error');
    if (ok) {
      store.fetchQueue();
    }
  } catch (err: any) {
    const msg = err?.response?.status === 403
      ? `没有权限${actionHint}`
      : (err?.response?.data?.error || '操作失败');
    store.notify(msg, 'error');
  } finally {
    spotifyTrackBusyKey.value = null;
    spotifyTrackBusyAction.value = null;
  }
}

async function playNativeLinkPlaylist(mode: 'replace' | 'append') {
  const pl = nativeLinkPlaylist.value;
  if (!pl || nativePlaylistBusy.value) return;
  nativePlaylistBusy.value = true;
  nativePlaylistBusyMode.value = mode;
  try {
    if (pl.resourceType === 'video') {
      if (pl.songs.length === 0) return;
      if (mode === 'replace') {
        await store.playSong(pl.songs[0], true);
        for (let i = 1; i < pl.songs.length; i++) {
          await store.addSong(pl.songs[i], true, true);
        }
        if (pl.songs.length > 1) {
          store.notify(`已加载全部 ${pl.songs.length} 个分P，正在播放：${pl.songs[0].name}`, 'success');
          store.fetchQueue();
        }
      } else {
        for (const song of pl.songs) {
          await store.addSong(song, true, true);
        }
        store.notify(`已追加 ${pl.songs.length} 个分P到队列`, 'success');
        store.fetchQueue();
      }
      return;
    }
    await store.playPlaylist(pl.id, pl.platform, mode);
  } finally {
    nativePlaylistBusy.value = false;
    nativePlaylistBusyMode.value = null;
  }
}

async function importApplePlaylist(mode: 'replace' | 'append') {
  if (!appleMusicUrl.value || appleMusicImporting.value) return;
  const botId = await store.ensureActiveBot();
  if (!botId) {
    store.notify('请先连接一个音乐机器人', 'error');
    return;
  }
  appleMusicImporting.value = true;
  appleMusicImportingMode.value = mode;
  const amLabel = appleMusicPlaylist.value?.resourceType === 'album'
    ? 'Apple Music 专辑'
    : appleMusicPlaylist.value?.resourceType === 'song'
      ? 'Apple Music 单曲'
      : 'Apple Music 歌单';
  store.notify(mode === 'replace' ? `正在匹配并播放 ${amLabel}...` : `正在匹配并追加 ${amLabel}...`, 'info');
  try {
    const res = await axios.post(`/api/player/${botId}/applemusic/play-playlist`, {
      url: appleMusicUrl.value,
      mode,
    });
    const ok = res.data?.ok !== false;
    store.notify(res.data?.message || (ok ? `已开始导入 ${amLabel}` : '导入失败'), ok ? 'success' : 'error');
    if (ok) {
      store.fetchQueue();
    }
  } catch (err: any) {
    store.notify(err?.response?.data?.error || `导入 ${amLabel} 失败`, 'error');
  } finally {
    appleMusicImporting.value = false;
    appleMusicImportingMode.value = null;
  }
}

async function playAppleTrack(track: AppleMusicTrackItem, action: 'play' | 'playNext' | 'add', key: string) {
  if (appleTrackBusyKey.value) return;
  const botId = await store.ensureActiveBot();
  if (!botId) {
    store.notify('请先连接一个音乐机器人', 'error');
    return;
  }
  appleTrackBusyKey.value = key;
  appleTrackBusyAction.value = action;
  const actionHint = action === 'play' ? '播放' : action === 'playNext' ? '加入下一首' : '加入队列';
  store.notify(`正在匹配「${track.name}」并${actionHint}...`, 'info');
  try {
    const res = await axios.post(`/api/player/${botId}/applemusic/play-track`, {
      track,
      action,
    });
    const ok = res.data?.ok === true;
    store.notify(res.data?.message || (ok ? `已${actionHint}：${track.name}` : '未找到可播放匹配曲目'), ok ? 'success' : 'error');
    if (ok) {
      store.fetchQueue();
    }
  } catch (err: any) {
    const msg = err?.response?.status === 403
      ? `没有权限${actionHint}`
      : (err?.response?.data?.error || '单曲匹配失败');
    store.notify(msg, 'error');
  } finally {
    appleTrackBusyKey.value = null;
    appleTrackBusyAction.value = null;
  }
}

const allSongs = ref<Song[]>([]);
const allAlbums = ref<Album[]>([]);
const allPlaylists = ref<Playlist[]>([]);
// "加载更多" 分页状态：hasMore 按 (类型, 音源) 记录，loadingMore 按类型记录。
const allArtists = ref<Artist[]>([]);
// Search history lives in localStorage (see searchHistory.ts) — loaded on mount
// so SSR/blocked-storage environments simply start empty.
const historyEntries = ref<SearchHistoryEntry[]>([]);
const historyOpen = ref(false);
const searchHistoryEnabled = session.searchHistoryEnabled;
watch(searchHistoryEnabled, (enabled) => {
  if (!enabled) historyOpen.value = false;
});
const hasMoreMap = ref<Record<string, boolean>>({});
const loadingMore = ref<Record<TabType, boolean>>({ songs: false, albums: false, playlists: false });
const loading = ref(false);
const searched = ref(false);
const uploading = ref(false);
const isDragging = ref(false);
const uploadMessage = ref('');
const uploadMessageType = ref<'info' | 'error'>('info');
const fileInput = ref<HTMLInputElement | null>(null);
const localAudioEnabled = ref(true);
const searchedSources = ref<Set<string>>(new Set());

const filteredSongs = computed(() =>
  allSongs.value.filter((s) => s.platform === selectedSource.value)
);

const filteredAlbums = computed(() =>
  allAlbums.value.filter((a) => a.platform === selectedSource.value)
);

const filteredPlaylists = computed(() =>
  allPlaylists.value.filter((p) => p.platform === selectedSource.value)
);

const filteredArtists = computed(() =>
  allArtists.value.filter((a) => a.platform === selectedSource.value)
);

const hasCurrentResults = computed(() =>
  Boolean(filteredSongs.value.length || filteredAlbums.value.length || filteredPlaylists.value.length || filteredArtists.value.length)
);

const hasLocalSongs = computed(() => localAudioEnabled.value && allSongs.value.some((s) => s.platform === 'local'));

// A slow or failed /providers request must never advertise a private library.
function sourceEnabled(p: string): boolean {
  if (p === 'subsonic' || p === 'jellyfin') return store.enabledProviders.includes(p);
  return store.enabledProviders.length === 0 || store.enabledProviders.includes(p);
}

/** Snap a disabled/stale selection to the configured default (or first enabled). */
function fixupSelectedSource() {
  if (selectedSource.value === 'local' || sourceEnabled(selectedSource.value)) return;
  const def = store.defaultSource as SearchSource;
  selectedSource.value = SEARCH_SOURCES.includes(def) && sourceEnabled(def)
    ? def
    : SEARCH_SOURCES.find((s) => s !== 'local' && sourceEnabled(s)) ?? 'netease';
}

// ---- 分页 / 加载更多 ----
function pageKey(type: TabType, source: string): string {
  return `${type}:${source}`;
}

const currentItems = computed(() => {
  if (activeTab.value === 'albums') return filteredAlbums.value;
  if (activeTab.value === 'playlists') return filteredPlaylists.value;
  return filteredSongs.value;
});

const currentLoadingMore = computed(() => loadingMore.value[activeTab.value]);

const currentHasMore = computed(
  () => hasMoreMap.value[pageKey(activeTab.value, selectedSource.value)] ?? false
);

// 有结果、还有下一页时才显示按钮；加载中时按钮保留但禁用并显示 spinner。
const showLoadMore = computed(() => currentItems.value.length > 0 && currentHasMore.value);

function resetPagination() {
  hasMoreMap.value = {};
  loadingMore.value = { songs: false, albums: false, playlists: false };
}

// 记录某个 (类型, 音源) 是否还有更多：返回条数 === PAGE_SIZE 视为还有下一页。
function setHasMore(type: TabType, source: string, returnedCount: number) {
  hasMoreMap.value = {
    ...hasMoreMap.value,
    [pageKey(type, source)]: hasMore(returnedCount, PAGE_SIZE),
  };
}

// 初始 /search/all 返回的是各音源合并的首页，按音源分组统计每种类型的条数。
function recordInitialHasMore(items: { platform: string }[], type: TabType) {
  const counts: Record<string, number> = {};
  for (const it of items) counts[it.platform] = (counts[it.platform] ?? 0) + 1;
  const next = { ...hasMoreMap.value };
  for (const [source, count] of Object.entries(counts)) {
    next[pageKey(type, source)] = hasMore(count, PAGE_SIZE);
  }
  hasMoreMap.value = next;
}

async function loadMore() {
  const type = activeTab.value;
  const source = selectedSource.value;
  if (loadingMore.value[type]) return;
  if (!currentHasMore.value) return;
  const offset = nextOffset(currentItems.value.length, PAGE_SIZE);
  loadingMore.value = { ...loadingMore.value, [type]: true };
  try {
    const res = await axios.get('/api/music/search', {
      params: { q: query.value, platform: source, limit: PAGE_SIZE, offset },
    });
    if (type === 'albums') {
      const incoming = (res.data.albums ?? []) as Album[];
      allAlbums.value = mergeDedup(allAlbums.value, incoming);
      setHasMore(type, source, incoming.length);
    } else if (type === 'playlists') {
      const incoming = (res.data.playlists ?? []) as Playlist[];
      allPlaylists.value = mergeDedup(allPlaylists.value, incoming);
      setHasMore(type, source, incoming.length);
    } else {
      const incoming = (res.data.songs ?? []) as Song[];
      allSongs.value = mergeDedup(allSongs.value, incoming);
      setHasMore(type, source, incoming.length);
    }
  } catch {
    // 保留 hasMore 现状，允许用户重试。
  } finally {
    loadingMore.value = { ...loadingMore.value, [type]: false };
  }
}

// Persist source preference
watch(selectedSource, (src) => {
  try { localStorage.setItem(SOURCE_STORAGE_KEY, src); } catch { /* ignore */ }
});

// B站 / 本地上传没有专辑和歌单页签，切换时强制回到单曲；若当前音源未搜索过则按需请求
watch(selectedSource, async (src) => {
  if ((src === 'bilibili' || src === 'local' || src === 'kugou') && activeTab.value !== 'songs') {
    activeTab.value = 'songs';
  }
  if (searched.value && query.value.trim() && !searchedSources.value.has(src)) {
    await fetchSource(src);
  }
});

function isFav(pl: { id: string; platform: string }): boolean {
  return store.isFavorited(pl.id, pl.platform);
}

async function toggleFavPlaylist(pl: { id: string; platform: string; name: string; coverUrl: string; songCount?: number }) {
  if (isFav(pl)) {
    const fav = store.favoritedPlaylists.find((f) => f.playlistId === pl.id && f.platform === pl.platform);
    if (fav) await store.removeFavorite(fav.id);
  } else {
    await store.addFavorite({
      platform: pl.platform,
      playlistId: pl.id,
      name: pl.name,
      coverUrl: pl.coverUrl,
      songCount: pl.songCount ?? 0,
    });
  }
}

async function fetchSource(source: SearchSource) {
  const q = query.value.trim();
  if (!q) return;
  loading.value = true;
  try {
    const res = await axios.get('/api/music/search', {
      params: { q, platform: source, limit: PAGE_SIZE, offset: 0 },
    });
    if (query.value.trim() !== q) return;

    const incomingSongs = (res.data.songs ?? []) as Song[];
    const incomingAlbums = (res.data.albums ?? []) as Album[];
    const incomingPlaylists = (res.data.playlists ?? []) as Playlist[];
    const incomingArtists = (res.data.artists ?? []) as Artist[];

    allSongs.value = mergeDedup(allSongs.value, incomingSongs);
    allAlbums.value = mergeDedup(allAlbums.value, incomingAlbums);
    allPlaylists.value = mergeDedup(allPlaylists.value, incomingPlaylists);
    allArtists.value = mergeDedup(allArtists.value, incomingArtists);

    setHasMore('songs', source, incomingSongs.length);
    setHasMore('albums', source, incomingAlbums.length);
    setHasMore('playlists', source, incomingPlaylists.length);

    searchedSources.value.add(source);
  } catch {
    if (query.value.trim() !== q) return;
    searchedSources.value.add(source);
  } finally {
    if (query.value.trim() === q) {
      loading.value = false;
    }
  }
}

async function doSearch() {
  const trimmed = query.value.trim();
  if (!trimmed) return;
  if (detectPlaylistLink(trimmed)) {
    await parsePlaylistLink(trimmed);
    return;
  }
  closePlaylistLinkPanel();
  recordHistory();
  searched.value = true;
  activeTab.value = 'songs';
  resetPagination();
  allSongs.value = [];
  allAlbums.value = [];
  allPlaylists.value = [];
  allArtists.value = [];
  searchedSources.value.clear();
  router.replace({ query: { q: query.value } });
  await fetchSource(selectedSource.value);
}

// ---- 搜索历史 ----
function recordHistory() {
  if (!searchHistoryEnabled.value) return;
  historyEntries.value = pushHistory(historyEntries.value, query.value, selectedSource.value);
  saveHistory(historyEntries.value);
}

/** Re-run a stored search, restoring the source it was made from. */
function applyHistory(entry: SearchHistoryEntry) {
  historyOpen.value = false;
  query.value = entry.q;
  if (SEARCH_SOURCES.includes(entry.platform as SearchSource) && sourceEnabled(entry.platform)) {
    selectedSource.value = entry.platform as SearchSource;
  }
  doSearch();
}

function removeHistoryEntry(entry: SearchHistoryEntry) {
  historyEntries.value = removeHistory(historyEntries.value, entry.q, entry.platform);
  saveHistory(historyEntries.value);
}

function clearAllHistory() {
  historyEntries.value = [];
  clearStoredHistory();
}


/** Must match LOCAL_UPLOAD_LIMIT in src/web/api/music.ts. */
const UPLOAD_MAX_MB = 500;
const UPLOAD_MAX_BYTES = UPLOAD_MAX_MB * 1024 * 1024;

// Video is accepted too (#149) — the server keeps only the audio track.
// Keep the extension list in sync with AUDIO_EXTENSIONS / VIDEO_EXTENSIONS in
// src/music/local.ts; the server re-validates, this just avoids a round-trip.
function isMediaFile(file: File): boolean {
  return file.type.startsWith('audio/')
    || file.type.startsWith('video/')
    || /\.(mp3|flac|wav|m4a|aac|ogg|opus|webm|wma|alac|aiff|ape|mp4|mov|avi|mkv|flv|wmv|m4v|mpg|mpeg|3gp|ts|m2ts|ogv)$/i.test(file.name);
}

async function uploadLocalFiles(fileList: File[]) {
  if (!localAudioEnabled.value) {
    uploadMessageType.value = 'error';
    uploadMessage.value = '本地音频播放已关闭';
    return;
  }
  const candidates = fileList.filter(isMediaFile);
  if (candidates.length === 0) {
    uploadMessageType.value = 'error';
    uploadMessage.value = '没有找到可上传的音频 / 视频文件';
    return;
  }

  // Reject oversize files before spending minutes uploading them (#149).
  // The server enforces the same cap (LOCAL_UPLOAD_LIMIT in
  // src/web/api/music.ts) and answers 413 — this only saves the round-trip,
  // which matters now that a single video can be hundreds of megabytes.
  const files = candidates.filter((f) => f.size <= UPLOAD_MAX_BYTES);
  const oversize = candidates.filter((f) => f.size > UPLOAD_MAX_BYTES);
  if (files.length === 0) {
    uploadMessageType.value = 'error';
    uploadMessage.value = `文件太大，单个文件上限 ${UPLOAD_MAX_MB} MB：${oversize[0].name}`;
    return;
  }

  uploading.value = true;
  uploadMessageType.value = 'info';
  uploadMessage.value = `正在上传 ${files.length} 个文件...`;

  const uploaded: Song[] = [];
  const failed: string[] = oversize.map((f) => `${f.name}: 超过 ${UPLOAD_MAX_MB} MB 上限`);
  for (const [i, file] of files.entries()) {
    // Videos are orders of magnitude bigger than the audio files this used to
    // handle (#149), so a silent "正在上传..." can sit there for minutes and
    // look hung. Report per-file percentage while the bytes are in flight, and
    // switch to a processing note once the server takes over (it still has to
    // probe the file and remux the audio track out).
    const label = files.length > 1 ? `（${i + 1}/${files.length}）` : '';
    const setProgress = (text: string) => {
      uploadMessageType.value = 'info';
      uploadMessage.value = `${text}${label}：${file.name}`;
    };
    setProgress('正在上传');
    try {
      const res = await axios.post('/api/music/local/upload', file, {
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-Filename': encodeURIComponent(file.name),
        },
        maxBodyLength: Infinity,
        onUploadProgress: (e) => {
          if (!e.total) return;
          const pct = Math.round((e.loaded / e.total) * 100);
          setProgress(pct >= 100 ? '服务端处理中' : `正在上传 ${pct}%`);
        },
      });
      if (res.data?.song) uploaded.push(res.data.song as Song);
    } catch (err: any) {
      failed.push(`${file.name}: ${err?.response?.data?.error || '上传失败'}`);
    }
  }

  if (uploaded.length > 0) {
    const uploadedKeys = new Set(uploaded.map((s) => `${s.platform}-${s.id}`));
    allSongs.value = [
      ...uploaded,
      ...allSongs.value.filter((s) => !uploadedKeys.has(`${s.platform}-${s.id}`)),
    ];
    selectedSource.value = 'local';
    activeTab.value = 'songs';
    searched.value = true;
    uploadMessageType.value = failed.length ? 'error' : 'info';
    uploadMessage.value = failed.length
      ? `已上传 ${uploaded.length} 个，失败 ${failed.length} 个：${failed[0]}`
      : `已上传 ${uploaded.length} 个本地音频`;
  } else {
    uploadMessageType.value = 'error';
    uploadMessage.value = failed[0] || '上传失败';
  }

  uploading.value = false;
}

function handleDrop(event: DragEvent) {
  isDragging.value = false;
  const files = Array.from(event.dataTransfer?.files ?? []);
  uploadLocalFiles(files);
}

function handleFileSelect(event: Event) {
  const input = event.target as HTMLInputElement;
  uploadLocalFiles(Array.from(input.files ?? []));
  input.value = '';
}

function badgeLabel(platform: string): string {
  if (platform === 'qq') return 'QQ';
  if (platform === 'bilibili') return 'B站';
  if (platform === 'youtube') return 'YouTube';
  if (platform === 'local') return '本地';
  if (platform === 'kugou') return '酷狗';
  if (platform === 'jellyfin') return 'Jellyfin';
  if (platform === 'subsonic') return 'Subsonic';
  return '网易云';
}

function badgeClass(platform: string): string {
  if (platform === 'qq') return 'badge-qq';
  if (platform === 'bilibili') return 'badge-bilibili';
  if (platform === 'youtube') return 'badge-youtube';
  if (platform === 'local') return 'badge-local';
  if (platform === 'kugou') return 'badge-kugou';
  if (platform === 'jellyfin') return 'badge-jellyfin';
  if (platform === 'subsonic') return 'badge-subsonic';
  return 'badge-netease';
}

async function loadLocalAudioSetting() {
  try {
    const res = await axios.get('/api/bot/settings');
    localAudioEnabled.value = res.data.localAudioEnabled ?? true;
    if (!localAudioEnabled.value && selectedSource.value === 'local') {
      selectedSource.value = 'netease';
    }
  } catch {
    // Guests may not be allowed to read settings; backend still enforces the switch.
  }
}

onMounted(async () => {
  loadLocalAudioSetting();
  historyEntries.value = loadHistory();
  if (query.value) doSearch();
  await store.fetchProviders();
  fixupSelectedSource();
});
</script>

<style lang="scss" scoped>
.back-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  opacity: 0.7;
  margin-bottom: 16px;
  transition: opacity var(--transition-fast);
  &:hover { opacity: 1; }
}

.search-header {
  margin-bottom: 24px;
}

.local-upload {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 16px;
  border: 1px dashed var(--border-color);
  border-radius: var(--radius-md);
  background: var(--bg-card);
  transition: border-color var(--transition-fast), background var(--transition-fast), transform var(--transition-fast);

  &.dragging {
    border-color: var(--color-primary);
    background: var(--color-primary-10);
    transform: translateY(-1px);
  }

  &.uploading {
    opacity: 0.8;
  }
}

.upload-icon {
  flex-shrink: 0;
  font-size: 28px;
  color: var(--color-primary);
}

.upload-copy {
  flex: 1;
  min-width: 0;
}

.upload-title {
  font-size: 14px;
  font-weight: var(--fw-semi);
  color: var(--text-primary);
}

.upload-subtitle {
  margin-top: 3px;
  font-size: 12px;
  color: var(--text-tertiary);
  line-height: 1.4;
}

.upload-btn {
  flex-shrink: 0;
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  background: var(--color-primary);
  color: var(--color-on-primary);
  font-size: 13px;
  font-weight: var(--fw-semi);
  cursor: pointer;

  &:disabled {
    cursor: not-allowed;
    opacity: 0.65;
  }
}

.file-input {
  display: none;
}

.local-upload.disabled {
  opacity: 0.65;
  border-style: solid;
}

.upload-message {
  margin-top: 8px;
  font-size: 12px;
  color: var(--text-secondary);

  &.error {
    color: #e74c3c;
  }
}

.search-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  padding: 14px 20px;
  background: var(--bg-card);
  border-radius: var(--radius-md);
  margin-bottom: 16px;
}

.search-clear {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  font-size: 18px;
  color: var(--text-tertiary);
  cursor: pointer;
  transition: color var(--transition-fast);

  &:hover { color: var(--text-primary); }
}

.history-dropdown {
  position: absolute;
  top: calc(100% - 10px);
  left: 0;
  right: 0;
  z-index: 20;
  padding: 8px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.35);
}

.history-dropdown-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px 8px;
  font-size: 12px;
  color: var(--text-tertiary);
}

.history-clear-btn {
  font-size: 12px;
  font-family: inherit;
  color: var(--text-secondary);
  cursor: pointer;

  &:hover { color: var(--color-primary); }
}

.history-dropdown-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background var(--transition-fast);

  &:hover { background: var(--bg-card); }
}

.history-item-icon {
  flex-shrink: 0;
  font-size: 16px;
  color: var(--text-tertiary);
}

.history-item-query {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-item-remove {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  font-size: 14px;
  color: var(--text-tertiary);
  cursor: pointer;
  opacity: 0;
  transition: opacity var(--transition-fast), color var(--transition-fast);

  .history-dropdown-item:hover & { opacity: 1; }

  &:hover { color: #e74c3c; }
}

.search-intro {
  padding: 24px 0;
}

.history-tags-title {
  font-size: 13px;
  color: var(--text-tertiary);
  margin-bottom: 12px;
}

.history-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.history-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 999px;
  background: var(--bg-card);
  color: var(--text-secondary);
  border: 1px solid var(--border-color);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  transition: color var(--transition-fast), border-color var(--transition-fast);

  &:hover {
    color: var(--color-primary);
    border-color: var(--color-primary);
  }
}

.search-intro-text {
  font-size: 14px;
  color: var(--text-tertiary);
}

.artist-row {
  display: flex;
  gap: 18px;
  overflow-x: auto;
  padding-bottom: 8px;
  margin-bottom: 16px;
}

.artist-card {
  flex: 0 0 auto;
  width: 104px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  text-decoration: none;
  color: inherit;
}

.artist-avatar {
  width: 96px;
  height: 96px;
  border-radius: 50%;
  object-fit: cover;
  background: var(--bg-secondary);
  transition: transform var(--transition-fast);
}

.artist-avatar-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 34px;
  color: var(--text-tertiary);
}

.artist-card:hover .artist-avatar {
  transform: scale(1.05);
}

.artist-card-name {
  margin-top: 8px;
  max-width: 100%;
  font-size: 13px;
  font-weight: var(--fw-semi);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.artist-card-sub {
  font-size: 11px;
  color: var(--text-tertiary);
}

.search-icon {
  font-size: 22px;
  opacity: 0.4;
  margin-right: 12px;
}

.search-input {
  flex: 1;
  border: none;
  background: none;
  outline: none;
  font-size: 16px;
  font-family: inherit;
  color: var(--text-primary);

  &::placeholder {
    color: var(--text-tertiary);
  }
}

.loading {
  text-align: center;
  padding: 40px;
  color: var(--text-secondary);
}

.empty {
  text-align: center;
  padding: 60px;
  color: var(--text-tertiary);
  font-size: 14px;
}

.results {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.source-bar {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}

.source-btn {
  padding: 5px 16px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-family: inherit;
  font-weight: var(--fw-semi);
  color: var(--text-secondary);
  background: var(--bg-card);
  cursor: pointer;
  transition: all var(--transition-fast);
  white-space: nowrap;

  &:hover { color: var(--text-primary); }

  &.active {
    color: var(--color-primary);
    background: var(--color-primary-12);
  }
}

.tab-bar {
  display: flex;
  gap: 6px;
  margin-bottom: 24px;
  padding: 4px;
  background: var(--bg-card);
  border-radius: var(--radius-md);
  width: fit-content;
}

.tab {
  padding: 8px 20px;
  border-radius: calc(var(--radius-md) - 2px);
  font-size: 14px;
  font-family: inherit;
  font-weight: var(--fw-semi);
  color: var(--text-secondary);
  background: transparent;
  cursor: pointer;
  transition: all var(--transition-fast);
  white-space: nowrap;

  &:hover { color: var(--text-primary); }

  &.active {
    background: var(--color-primary);
    color: var(--color-on-primary);
    .tab-count { opacity: 0.85; }
  }
}

.tab-count {
  margin-left: 5px;
  opacity: 0.55;
  font-weight: var(--fw-regular);
  font-size: 13px;

  &::before { content: '('; }
  &::after  { content: ')'; }
}

.result-section {
  margin-bottom: 32px;
}

.load-more-wrap {
  display: flex;
  justify-content: center;
  margin: 8px 0 32px;
}

.load-more-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 28px;
  border-radius: var(--radius-md);
  font-size: 14px;
  font-family: inherit;
  font-weight: var(--fw-semi);
  color: var(--text-secondary);
  background: var(--bg-card);
  cursor: pointer;
  transition: color var(--transition-fast), background var(--transition-fast);

  &:hover:not(:disabled) {
    color: var(--color-primary);
    background: var(--color-primary-12);
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.7;
  }

  .spin {
    animation: load-more-spin 0.8s linear infinite;
  }
}

@keyframes load-more-spin {
  to { transform: rotate(360deg); }
}
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 16px 28px;
}
.card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  text-decoration: none;
  color: inherit;
  .card-name { font-size: 14px; line-height: 1.3; max-height: 2.6em; overflow: hidden; }
  .card-sub  { font-size: 12px; opacity: 0.6; }
}

.platform-badge {
  vertical-align: middle;
  flex-shrink: 0;
  font-size: var(--fs-micro);
  font-weight: var(--fw-semi);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  line-height: 1.4;
}

.badge-netease {
  background: var(--brand-netease-15);
  color: var(--brand-netease);
}

.badge-qq {
  background: var(--brand-qq-15);
  color: var(--brand-qq);
}

.badge-bilibili {
  background: var(--brand-bilibili-15);
  color: var(--brand-bilibili);
}

.badge-youtube {
  background: var(--brand-youtube-12);
  color: var(--brand-youtube);
}

.badge-local {
  background: var(--color-primary-10);
  color: var(--color-primary);
}

.badge-kugou {
  background: var(--brand-kugou-12);
  color: var(--brand-kugou);
}

.badge-jellyfin {
  background: var(--brand-jellyfin-12);
  color: var(--brand-jellyfin);
}

.badge-subsonic {
  background: var(--brand-subsonic-12);
  color: var(--brand-subsonic);
}

.fav-badge {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
  color: rgba(255, 255, 255, 0.7);
  font-size: 16px;
  cursor: pointer;
  opacity: 0;
  transition: opacity var(--transition-fast), color var(--transition-fast);
  z-index: 2;

  .card:hover & {
    opacity: 1;
  }

  &.favorited {
    color: #e74c3c;
    opacity: 1;
  }

  &:hover {
    color: #e74c3c;
    background: rgba(0, 0, 0, 0.7);
  }
}

/* 歌单链接即时检测提示条 */
.playlist-link-hint {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  margin-bottom: 14px;
  border-radius: var(--radius-md);
  background: rgba(51, 94, 234, 0.08);
  border: 1px solid rgba(51, 94, 234, 0.28);
  font-size: 13px;
  color: var(--text-primary);
}

.playlist-link-hint-icon {
  flex-shrink: 0;
  font-size: 20px;
  color: var(--color-primary);
}

.playlist-link-hint-text {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.playlist-link-hint-btn {
  flex-shrink: 0;
  padding: 6px 14px;
  border-radius: var(--radius-sm);
  background: var(--color-primary);
  color: #fff;
  font-size: 12px;
  font-family: inherit;
  font-weight: var(--fw-semi);
  cursor: pointer;

  &:disabled {
    opacity: 0.65;
    cursor: not-allowed;
  }
}

.badge-applemusic {
  background: rgba(250, 35, 59, 0.14);
  color: #fa233b;
}

.am-native-tag {
  font-size: 12px;
  color: var(--text-tertiary);
}

.am-btn-favorited {
  color: #e74c3c;
  border-color: rgba(231, 76, 60, 0.45);
}

.am-btn-link {
  text-decoration: none;
}

/* Apple Music / 跨平台歌单解析面板 */
.am-panel {
  margin-bottom: 28px;
  padding: 20px;
  border-radius: var(--radius-md);
  background: var(--bg-card);
  border: 1px solid var(--border-color);
}

.am-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 28px 0;
  color: var(--text-secondary);
  font-size: 14px;

  .spin {
    animation: load-more-spin 0.8s linear infinite;
  }
}

.am-error-box {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  color: #e74c3c;
  font-size: 14px;
}

.am-error-text {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  line-height: 1.5;
}

.am-error-icon {
  flex-shrink: 0;
  font-size: 18px;
  margin-top: 2px;
}

.am-header {
  display: flex;
  gap: 20px;
  align-items: flex-start;
  margin-bottom: 18px;

  @media (max-width: 640px) {
    flex-direction: column;
  }
}

.am-meta {
  flex: 1;
  min-width: 0;
}

.am-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.am-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: var(--fw-semi);
  background: rgba(250, 35, 59, 0.14);
  color: #fa233b;
}

.am-pill-private {
  background: rgba(245, 158, 11, 0.15);
  color: #f59e0b;
}

.badge-spotify,
.sp-pill {
  background: rgba(29, 185, 84, 0.16);
  color: #1db954;
}

.sp-pill-direct {
  background: rgba(29, 185, 84, 0.14);
  color: #1db954;
}

.sp-pill-fallback {
  background: rgba(51, 94, 234, 0.14);
  color: var(--color-primary);
}

.am-close-btn {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  color: var(--text-tertiary);
  cursor: pointer;
  transition: color var(--transition-fast), background var(--transition-fast);

  &:hover {
    color: var(--text-primary);
    background: var(--bg-secondary);
  }
}

.am-name {
  margin: 0 0 6px;
  font-size: 20px;
  font-weight: var(--fw-bold, 700);
  color: var(--text-primary);
}

.am-desc {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--text-secondary);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.am-stats {
  font-size: 12px;
  color: var(--text-tertiary);
  margin-bottom: 14px;
}

.am-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.am-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-family: inherit;
  font-weight: var(--fw-semi);
  cursor: pointer;
  transition: opacity var(--transition-fast), background var(--transition-fast);

  &:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }

  .spin {
    animation: load-more-spin 0.8s linear infinite;
  }
}

.am-btn-primary {
  background: var(--color-primary);
  color: #fff;
}

.am-btn-secondary {
  background: var(--bg-secondary);
  color: var(--text-primary);
  border: 1px solid var(--border-color);
}

.am-empty {
  text-align: center;
  padding: 24px 0;
  color: var(--text-tertiary);
  font-size: 13px;
}

.am-track-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 480px;
  overflow-y: auto;
  border-top: 1px solid var(--border-color);
  padding-top: 12px;
}

.am-track-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  transition: background var(--transition-fast);

  &:hover {
    background: var(--bg-secondary);
  }
}

.am-track-index {
  width: 26px;
  text-align: right;
  font-size: 12px;
  color: var(--text-tertiary);
  flex-shrink: 0;
}

.am-track-info {
  flex: 1;
  min-width: 0;
}

.am-track-name {
  font-size: 14px;
  font-weight: var(--fw-semi);
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-track-sub {
  font-size: 12px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-track-album {
  color: var(--text-tertiary);
}

.am-track-duration {
  font-size: 12px;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.am-track-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.am-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  cursor: pointer;
  transition: color var(--transition-fast), background var(--transition-fast);

  &:hover:not(:disabled) {
    color: var(--color-primary);
    background: rgba(51, 94, 234, 0.12);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .spin {
    animation: load-more-spin 0.8s linear infinite;
  }
}
</style>

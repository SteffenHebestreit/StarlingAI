<template>
  <div class="app-shell overflow-hidden text-gray-100 flex flex-col">

    <!-- A route with meta.layout "bare" (layout/routeLayout.ts) has the viewport to itself: none of
         the shell is drawn for it — orbs, banner, header, sign-in dialog, toasts, palette, theme
         dialog, dock — only <main> with the page, which then fills the whole shell. -->

    <!-- Background orbs -->
    <div v-if="!bareLayout" class="bg-orb bg-orb-1" aria-hidden="true" />
    <div v-if="!bareLayout" class="bg-orb bg-orb-2" aria-hidden="true" />

    <!-- Model-unreachable banner: the gateway can't reach the configured model
         endpoint (e.g. a local LM Studio / Ollama that isn't running yet), so turns
         would fail with an unexplained empty answer. Auto-clears once it's up. -->
    <div
      v-if="!bareLayout && gateway.modelUnreachable"
      role="alert"
      class="relative z-20 shrink-0 border-b border-amber-500/40 bg-amber-500/15 px-4 py-2 text-center text-sm text-amber-100 backdrop-blur-lg"
    >
      No model endpoint reachable — the swarm can't answer until a provider is connected.
      Start your local model server (LM&nbsp;Studio / Ollama) or set a provider in
      <code class="font-mono">.env</code>; this clears automatically once it responds.
    </div>

    <!-- Access-denied banner: the gateway accepted the sign-in, but a route policy keeps this
         account's role off the live dashboard socket (close code 4403). The token is kept, so
         pages that work over REST still do; the socket is not retried. -->
    <div
      v-if="!bareLayout && gateway.accessDenied"
      role="alert"
      class="relative z-20 shrink-0 border-b border-amber-500/40 bg-amber-500/15 px-4 py-2 text-center text-sm text-amber-100 backdrop-blur-lg"
    >
      This account has no access to the live dashboard.
      <button type="button" class="ml-2 underline underline-offset-2 hover:text-white" @click="openAccountLogin">
        Sign in with another account
      </button>
    </div>

    <!-- Header -->
    <header v-if="!bareLayout" ref="headerRef" class="app-header relative z-10 shrink-0 px-3 py-3 backdrop-blur-lg sm:px-5">

      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">

        <!-- Logo + brand: always a way home to the chat interface -->
        <router-link to="/" class="flex items-center gap-2 sm:gap-3 min-w-0" title="Open chat">
          <img
            :src="product.logo"
            :alt="`${product.name} logo`"
            class="h-9 w-9 shrink-0 object-contain drop-shadow-[0_8px_18px_rgba(34,211,238,0.22)]"
          />
          <div class="flex flex-col leading-none min-w-0">
            <span class="font-display font-semibold text-base bg-linear-to-r/srgb from-cyan-300 via-sky-300 to-violet-300 bg-clip-text text-transparent tracking-wide">
              {{ product.name }}
            </span>
            <span class="hidden sm:inline font-label text-[10px] uppercase tracking-[0.18em] text-cyan-200/70 mt-1">
              {{ product.tagline }}
            </span>
          </div>
        </router-link>

        <!-- Where you are: every page but the chat names itself here, since the navigation
             itself is folded away behind the burger. -->
        <nav v-if="currentPage" class="app-crumb" aria-label="Current page">
          <span class="app-crumb__sep" aria-hidden="true">/</span>
          <span v-if="currentPage.group" class="app-crumb__group">{{ currentPage.group }}</span>
          <span v-if="currentPage.group" class="app-crumb__sep app-crumb__sep--inner" aria-hidden="true">/</span>
          <span class="app-crumb__page" aria-current="page">{{ currentPage.label }}</span>
        </nav>

        <div class="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 sm:gap-4">
          <!-- Connection status: a readout, set like the header's other instrument labels. -->
          <div
            class="app-status flex items-center gap-2 shrink-0"
            :class="gateway.connected ? '' : gateway.connecting || gateway.reconnecting ? 'app-status--wait' : 'app-status--down'"
            role="status"
            :aria-label="connectionLabel"
            :title="connectionLabel"
          >
            <div :class="[
              'w-1.5 h-1.5 rounded-full transition-colors',
              gateway.connected ? 'bg-emerald-400 dot-pulse'
              : gateway.connecting || gateway.reconnecting ? 'bg-amber-400 motion-safe:animate-pulse'
              : 'bg-red-500'
            ]" />
            <!-- A lost connection is worth words on a phone too; "Connected" is not. -->
            <span class="app-status__label" :class="gateway.connected ? 'hidden sm:inline' : ''">{{ connectionLabel }}</span>
          </div>

          <!-- The command palette's way in for whoever does not know the shortcut yet. -->
          <button
            type="button"
            class="hud-btn hidden h-9 w-9 shrink-0 items-center justify-center sm:inline-flex"
            :aria-label="`Search pages and actions (${paletteShortcut})`"
            :title="`Search pages and actions (${paletteShortcut})`"
            @click="paletteOpen = true"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="h-[17px] w-[17px]" aria-hidden="true">
              <circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" />
            </svg>
          </button>

          <!-- Burger: the main nav and header tools live behind this toggle so
               the default chrome is just brand + status + account. -->
          <button
            ref="burgerRef"
            type="button"
            class="nav-burger hud-btn inline-flex h-9 w-9 shrink-0 items-center justify-center"
            :class="navOpen ? 'hud-btn--active' : ''"
            :aria-expanded="navOpen"
            aria-label="Toggle navigation"
            title="Navigation"
            @click="navOpen = !navOpen"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="h-[18px] w-[18px]">
              <path d="M4 7h16" /><path d="M4 12h16" /><path d="M4 17h16" />
            </svg>
          </button>

          <!-- Click-away catcher + nav panel (everything beyond brand/status/
               account lives here, summoned by the burger). Teleported to
               <body> so it escapes the header's stacking context — otherwise
               the chat content paints over it. -->
          <Teleport to="body">
          <div v-if="navOpen" class="fixed inset-0 z-225" @click="navOpen = false" />
          <Transition name="hud-pop">
          <div v-if="navOpen" ref="navPanelRef" class="app-nav-panel" :style="navPanelStyle">
            <div class="app-nav-panel__meta">
              <span>v{{ appVersion }}</span>
              <span>{{ gateway.connected ? 'Online' : 'Offline' }}</span>
            </div>

          <!-- Drill-down: the panel content is REPLACED by a group's items;
               the back row climbs up a level. Slide direction follows the
               navigation direction. -->
          <Transition :name="navLevel ? 'nav-fwd' : 'nav-back'" mode="out-in">
          <div v-if="!navLevel" key="root" class="app-nav-panel__level">

          <button type="button" class="app-nav-panel__search" @click="openPaletteFromNav">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="h-4 w-4" aria-hidden="true">
              <circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" />
            </svg>
            <span>Go to a page or action…</span>
            <kbd>{{ paletteShortcut }}</kbd>
          </button>

          <!-- Model switch: Local ⇄ presets (e.g. Claude via the Anthropic
               provider). Appears once the gateway reports at least one
               switchable preset; shown only to an account the gateway lets
               change it (admin under multi-user auth). The gear opens the
               Claude subscription connect/manage modal. -->
          <div
            v-if="modelPreset.available && modelPreset.canChange"
            class="flex shrink-0 items-center gap-0.5 rounded-full border border-white/10 bg-white/5 p-0.5"
            role="group"
            aria-label="Model switch"
            :title="`Active model: ${modelPreset.activePrimary ?? modelPreset.defaultPrimary}`"
          >
            <button
              type="button"
              class="rounded-full border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-60"
              :class="modelPreset.active === null
                ? 'border-emerald-400/30 bg-emerald-500/15 text-emerald-200'
                : 'border-transparent text-gray-400 hover:text-gray-200'"
              :disabled="modelPreset.switching"
              :title="`Local default: ${modelPreset.defaultPrimary}`"
              @click="switchModelPreset(null)"
            >
              Local
            </button>
            <button
              v-for="preset in modelPreset.presets"
              :key="preset.name"
              type="button"
              class="rounded-full border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-60"
              :class="modelPreset.active === preset.name
                ? 'border-orange-400/35 bg-orange-500/15 text-orange-200'
                : 'border-transparent text-gray-400 hover:text-gray-200'"
              :disabled="modelPreset.switching"
              :title="preset.primary"
              @click="switchModelPreset(preset.name)"
            >
              {{ preset.label }}
            </button>
            <button
              type="button"
              class="ml-0.5 flex h-8 w-8 items-center justify-center rounded-full text-gray-500 transition hover:bg-white/5 hover:text-gray-300"
              title="Claude settings — model & subscription"
              aria-label="Claude settings"
              @click="openModelConnect"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-3.5 w-3.5">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
          </div>

          <!-- No Claude connected yet → entry point to the browser login. -->
          <button
            v-if="!modelPreset.oauthConnected && modelPreset.canChange && gateway.connected"
            type="button"
            class="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-orange-400/25 bg-orange-500/10 px-3 py-1.5 text-[11px] font-medium text-orange-200 transition hover:border-orange-300/45 hover:bg-orange-500/15"
            @click="openModelConnect"
          >
            Connect Claude
          </button>

          <button
            v-if="notifications.supported && notifications.permission === 'default'"
            type="button"
            class="inline-flex items-center rounded-full border border-cyan-400/25 bg-cyan-500/10 px-3 py-1.5 text-[11px] font-medium text-cyan-200 transition hover:border-cyan-300/45 hover:bg-cyan-500/15"
            @click="enableBrowserNotifications"
          >
            Enable Notifications
          </button>

          <!-- Top-level nav: leaf routes navigate, groups drill down. -->
          <nav class="app-nav flex flex-col items-stretch gap-1" aria-label="Main navigation">
            <template v-for="entry in navEntries" :key="entry.kind === 'leaf' ? entry.to : entry.label">
              <RouterLink
                v-if="entry.kind === 'leaf'"
                :to="entry.to"
                class="inline-flex items-center rounded-full border px-3 py-2 text-sm font-medium transition-colors"
                :class="$route.path === entry.to
                  ? 'border-purple-400/40 bg-purple-500/12 text-purple-100 shadow-[0_12px_30px_rgba(91,33,182,0.22)]'
                  : 'border-transparent text-gray-300 hover:border-white/10 hover:bg-white/5 hover:text-white'"
                :aria-current="$route.path === entry.to ? 'page' : undefined"
                @click="navOpen = false"
              >
                {{ entry.label }}
              </RouterLink>
              <button
                v-else
                type="button"
                class="nav-group__trigger inline-flex items-center rounded-full border border-transparent px-3 py-2 text-sm font-medium transition-colors hover:border-white/10 hover:bg-white/5"
                :class="groupHoldsCurrentPage(entry) ? 'nav-group__trigger--current' : ''"
                :aria-current="groupHoldsCurrentPage(entry) ? 'true' : undefined"
                @click="navLevel = entry.label"
              >
                <span>{{ entry.label }}</span>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-3.5 w-3.5" aria-hidden="true">
                  <path d="M9 6l6 6-6 6" />
                </svg>
              </button>
            </template>
          </nav>

          </div>

          <!-- Sub-level: the group's items replace the panel content. -->
          <div v-else key="sub" class="app-nav-panel__level">
            <button type="button" class="app-nav-panel__back" @click="navLevel = null">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4" aria-hidden="true">
                <path d="M15 18l-6-6 6-6" />
              </svg>
              <span>{{ navLevel }}</span>
            </button>
            <nav class="app-nav-panel__sublist" aria-label="Section navigation">
              <RouterLink
                v-for="item in activeGroupItems"
                :key="item.to"
                :to="item.to"
                class="app-nav-panel__subitem"
                :class="$route.path === item.to ? 'app-nav-panel__subitem--active' : ''"
                :aria-current="$route.path === item.to ? 'page' : undefined"
                @click="navOpen = false"
              >
                <span>{{ item.label }}</span>
                <span v-if="item.hint" class="app-nav-panel__subitem-hint">{{ item.hint }}</span>
              </RouterLink>
            </nav>
          </div>
          </Transition>

          </div>
          </Transition>
          </Teleport>

          <!-- Account: far-right icon that opens a small menu — username + sign
               out when signed in, or a sign-in entry point in token mode. -->
          <div class="relative shrink-0">
            <button
              ref="accountBtnRef"
              type="button"
              class="hud-btn inline-flex h-9 w-9 items-center justify-center"
              :class="signedInUser ? 'hud-btn--active' : ''"
              :title="signedInUser ? (currentUser?.displayName ?? currentUser?.username) : 'Sign in'"
              :aria-label="signedInUser ? 'Account menu' : 'Sign in'"
              aria-haspopup="menu"
              :aria-expanded="accountMenuOpen"
              @click="toggleAccountMenu"
            >
              <svg v-if="signedInUser" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-[18px] w-[18px]">
                <circle cx="12" cy="8" r="4" />
                <path d="M4 20c0-4 3.6-6 8-6s8 2 8 6" />
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-[18px] w-[18px]">
                <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
                <path d="M10 17l5-5-5-5" />
                <path d="M15 12H3" />
              </svg>
            </button>

            <!-- Teleported to <body> so it escapes the header's stacking
                 context (otherwise the page content paints over it). -->
            <Teleport to="body">
              <div v-if="accountMenuOpen" class="fixed inset-0 z-popover-catch" @click="accountMenuOpen = false" />

              <Transition name="hud-pop">
              <div
                v-if="accountMenuOpen"
                class="fixed z-popover w-56 overflow-hidden rounded-xl border border-white/10 bg-gray-900/95 shadow-2xl shadow-black/40 backdrop-blur-xl"
                :style="accountMenuStyle"
                role="menu"
              >
              <div class="border-b border-white/10 px-3 py-2.5">
                <template v-if="signedInUser">
                  <div class="truncate text-sm font-medium text-gray-100">{{ currentUser?.displayName ?? currentUser?.username }}</div>
                  <div
                    class="mt-0.5 text-[10px] uppercase tracking-wider"
                    :class="currentUser?.role === 'viewer' ? 'text-amber-300' : 'text-cyan-300/80'"
                  >
                    {{ currentUser?.role === 'viewer' ? 'Viewer · read-only' : 'Operator' }}
                  </div>
                </template>
                <template v-else>
                  <div class="text-sm font-medium text-gray-100">Not signed in</div>
                  <div class="mt-0.5 text-[10px] text-gray-500">Token / single-operator mode</div>
                </template>
              </div>
              <!-- Palette and typeface are kept in this browser, so they are everyone's to set:
                   the Settings page that also shows them is for operators only. -->
              <button
                type="button"
                role="menuitem"
                class="block w-full px-3 py-2 text-left text-sm text-gray-300 transition hover:bg-white/5 hover:text-white"
                @click="openTheme"
              >
                Theme
              </button>
              <button
                type="button"
                role="menuitem"
                class="block w-full px-3 py-2 text-left text-sm text-gray-300 transition hover:bg-white/5 hover:text-white"
                @click="openAccountLogin"
              >
                {{ signedInUser ? 'Switch account' : 'Sign in' }}
              </button>
              <button
                v-if="signedInUser"
                type="button"
                role="menuitem"
                class="block w-full px-3 py-2 text-left text-sm text-red-300 transition hover:bg-red-500/10 hover:text-red-200"
                @click="signOutFromMenu"
              >
                Sign out
              </button>
              </div>
              </Transition>
            </Teleport>
          </div>
        </div>
      </div>
    </header>

    <!-- Login modal: auto-shown when disconnected/auth-failed, or opened on
         demand (e.g. token mode → sign in as a created user / switch account).
         When it shows and whether it closes: composables/loginModal.ts.
         A bare page signs in its own way, if at all. -->
    <LoginModal
      v-if="!bareLayout && loginModal.visible"
      :dismissible="loginModal.dismissible"
      :sso-error="ssoError"
      @close="showLogin = false"
    />

    <!-- Under the header, wherever it ends (toastStackStyle); the class's top is for the moment before it is measured. -->
    <TransitionGroup
      v-if="!bareLayout"
      name="toast"
      tag="div"
      class="pointer-events-none fixed right-4 top-18 z-toast flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-3"
      :style="toastStackStyle"
    >
      <section
        v-for="item in toasts"
        :key="item.id"
        class="pointer-events-auto overflow-hidden rounded-2xl border bg-gray-950/92 shadow-[0_18px_50px_rgba(0,0,0,0.45)] backdrop-blur-xl"
        :class="notificationCardClass(item.level)"
        role="status"
        aria-live="polite"
      >
        <div class="flex items-start gap-3 px-4 py-3.5">
          <div class="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full" :class="notificationDotClass(item.level)" />
          <div class="min-w-0 flex-1">
            <div class="flex items-start justify-between gap-3">
              <div>
                <div class="text-sm font-semibold text-gray-50">{{ item.title }}</div>
                <div v-if="item.category" class="mt-0.5 text-[10px] uppercase tracking-[0.18em] text-gray-500">{{ item.category }}</div>
              </div>
              <button
                class="rounded-full border border-white/10 px-2 py-0.5 text-[11px] text-gray-400 transition hover:border-white/20 hover:text-gray-200"
                @click="takeDown(item)"
              >
                Dismiss
              </button>
            </div>
            <p class="mt-2 max-h-60 overflow-y-auto whitespace-pre-line wrap-break-word text-sm leading-5 text-gray-300">{{ item.message }}</p>
            <div class="mt-3 flex items-center justify-between gap-3 text-[11px] text-gray-500">
              <span>{{ formatNotificationTime(item.createdAt) }}</span>
              <!-- A toast that brings its own button (the update notice's Reload). -->
              <button
                v-if="item.action"
                type="button"
                class="rounded-full border border-white/10 px-2.5 py-1 text-gray-300 transition hover:border-white/20 hover:text-white"
                @click="runNotificationAction(item)"
              >
                {{ item.action.label }}
              </button>
              <!-- A notice of a conversation (a scheduled task's post, an approval or a question that
                   waits there): Open goes to that one, not to whichever is on the chat page. None
                   for the one in front of them. -->
              <template v-else-if="item.targetPath === '/' && item.sessionId">
                <button
                  v-if="$route.path !== '/' || gateway.currentSessionId !== item.sessionId"
                  type="button"
                  class="rounded-full border border-white/10 px-2.5 py-1 text-gray-300 transition hover:border-white/20 hover:text-white"
                  @click="openConversation(item)"
                >
                  Open
                </button>
              </template>
              <RouterLink
                v-else-if="item.targetPath"
                :to="item.targetPath"
                class="rounded-full border border-white/10 px-2.5 py-1 text-gray-300 transition hover:border-white/20 hover:text-white"
              >
                Open
              </RouterLink>
            </div>
          </div>
        </div>
      </section>
    </TransitionGroup>

    <!-- Router view. NOTE: no <Transition> here — several pages (Chat) are
         multi-root with position:fixed panels, which a transition transform
         would re-anchor mid-animation. Page-level motion lives in the pages. -->
    <main class="relative z-10 flex-1 min-h-0 overflow-hidden">
      <RouterView />
    </main>

    <!-- The one "are you sure?" dialog, for any page that asks (composables/useConfirm.ts). Kept on
         a bare page too: it shows only when the page itself asks, and without it a confirmAction()
         there would never be answered. -->
    <ConfirmHost />

    <CommandPalette
      v-if="!bareLayout"
      :open="paletteOpen"
      :commands="paletteCommands"
      :current-path="$route.path"
      @close="paletteOpen = false"
      @choose="runPaletteCommand"
    />

    <!-- Theme: the appearance picker in a dialog, opened from the account menu. -->
    <Teleport to="body">
      <div
        v-if="!bareLayout && themeOpen"
        class="fixed inset-0 z-modal flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        @click.self="closeTheme"
      >
        <div
          ref="themeDialogRef"
          class="glass-card modal-pop flex max-h-full w-full max-w-2xl flex-col"
          role="dialog"
          aria-modal="true"
          aria-labelledby="theme-dialog-title"
        >
          <div class="flex items-center justify-between gap-3 border-b border-white/10 px-5 py-4">
            <div class="min-w-0">
              <h2 id="theme-dialog-title" class="heading-md">Theme</h2>
              <p class="mt-0.5 text-xs text-gray-400">Palette and typeface. Kept in this browser.</p>
            </div>
            <button ref="themeCloseRef" type="button" class="btn-ghost shrink-0 rounded-xl px-3 py-1.5 text-xs" @click="closeTheme">
              Close
            </button>
          </div>
          <div class="min-h-0 overflow-y-auto px-5 py-4">
            <AppearanceSettings />
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Claude subscription connect / manage (browser OAuth verification). -->
    <ModelConnectModal
      v-if="!bareLayout && showModelConnect"
      @close="showModelConnect = false"
      @connected="onClaudeConnected"
    />

    <!-- Global operator requests: approvals + live-browser handoff, reachable
         from any page (e.g. for scenes/jobs started from the dropdown). -->
    <OperatorRequestsDock v-if="!bareLayout && gateway.connected" />
    <!-- Extensions' app-wide components (extensions/registry.ts shellComponents): watchers, toast or
         banner regions, each behind an error boundary. Part of the shell, so they take every guard
         the dock above takes except its connection one (ExtensionShellHost.test.ts checks this);
         mounted afresh whenever the signed-in user changes. -->
    <ExtensionShellHost v-if="!bareLayout" :components="extensionShell" :session="currentUser?.username ?? ''" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { NavigationFailureType, RouterLink, RouterView, isNavigationFailure, useRoute, useRouter } from "vue-router";
import { useGatewayStore } from "@/stores/gateway";
import { useAuthStore } from "@/stores/auth";
import { useProductStore } from "@/stores/product";
import { extensionNavEntries, extensionShellComponents } from "@/extensions/registry";
import ExtensionShellHost from "@/extensions/ExtensionShellHost";
import { useModelPresetStore } from "@/stores/modelPreset";
import { useNotificationStore, type BrowserNotificationItem, type NotificationLevel } from "@/stores/notifications";
import { needAHand, onDashboard, toastsBeside, useToldHere } from "@/companion/told";
import LoginModal from "@/components/LoginModal.vue";
import { readSsoReturn } from "@/composables/ssoReturn";
import { loginModalState } from "@/composables/loginModal";
import ModelConnectModal from "@/components/ModelConnectModal.vue";
import AppearanceSettings from "@/components/AppearanceSettings.vue";
import OperatorRequestsDock from "@/components/OperatorRequestsDock.vue";
import { appVersion } from "@/appVersion";
import { useEscapeToClose } from "@/composables/useEscapeToClose";
import { useFocusTrap } from "@/composables/useFocusTrap";
import ConfirmHost from "@/components/ConfirmHost.vue";
import CommandPalette from "@/components/CommandPalette.vue";
import { isPaletteShortcut, type PaletteCommand } from "@/composables/commandPalette";
import { holdAppUpdate } from "@/composables/appUpdate";
import { routeIsBare } from "@/layout/routeLayout";
import { desktopBridge } from "@/desktop/bridge";

const gateway = useGatewayStore();
holdAppUpdate(() => gateway.reloadCosts);
const auth = useAuthStore();
// Branding (name / tagline / logo) comes from GET /api/product so a fork rebrands
// via product.json without editing this shell (docs/fork-boilerplate-plan.md WS1).
const product = useProductStore();
const notifications = useNotificationStore();
const modelPreset = useModelPresetStore();
const $route = useRoute();
const router = useRouter();
// The page on screen asked for no shell (route meta.layout "bare"): the template draws only the
// page, and the shell's keyboard shortcut stays out of its way. Right from a cold load's first
// frame, before the page itself has arrived (routeIsBare says how).
const bareLayout = computed(() => routeIsBare(router));

// Header model switch (Local ⇄ Claude). The gateway persists the choice in the
// runtime overlay, so it survives restarts and applies to the whole swarm.
async function switchModelPreset(name: string | null): Promise<void> {
  if (modelPreset.active === name) return;
  await modelPreset.activate(name);
  if (modelPreset.error) {
    notifications.pushLocalNotification({
      title: "Model switch failed",
      message: modelPreset.error,
      level: "error",
      category: "models",
    });
    return;
  }
  notifications.pushLocalNotification({
    title: name ? `Switched to ${name}` : "Switched to local model",
    message: `All agents now use ${modelPreset.activePrimary ?? modelPreset.defaultPrimary}`,
    level: "success",
    category: "models",
  });
}

const currentUser = computed(() => auth.currentUser);
// A real per-user identity (multi-user auth). The bootstrap admin token and the
// legacy single-operator token have none, so the account menu shows a sign-in entry.
const signedInUser = computed(() => Boolean(currentUser.value && currentUser.value.username !== "admin"));
const signOut = auth.signOut;

// Manual login-modal trigger (token mode → sign in as a created user / switch account).
const showLogin = ref(false);
const loginModal = computed(() => loginModalState({
  requested: showLogin.value,
  authFailed: gateway.authFailed,
  connected: gateway.connected,
  connecting: gateway.connecting,
  reconnecting: gateway.reconnecting,
  accessDenied: gateway.accessDenied,
}));
// Why the last SSO sign-in ended without a token: the gateway's code, which the login modal shows
// a message for. Cleared once a sign-in connects.
const ssoError = ref<string | null>(null);

// Burger nav panel: the main nav + header tools are hidden by default and
// summoned here; navigating closes it. Groups drill down into a sub-level
// that replaces the panel content (navLevel = the open group's label).
const navOpen = ref(false);
const navLevel = ref<string | null>(null);
const burgerRef = ref<HTMLElement | null>(null);
const navPanelRef = ref<HTMLElement | null>(null);
watch(() => $route.path, () => { navOpen.value = false; });
// Where the header ends on screen. Not a fixed distance from the top: the "model unreachable"
// banner above pushes the header down, and on a phone the header wraps onto a second row. The
// nav panel and the toasts both hang under this edge, so neither lies over the header.
const headerRef = ref<HTMLElement | null>(null);
const headerBottom = ref(0);
function measureHeader(): number {
  headerBottom.value = headerRef.value?.getBoundingClientRect().bottom ?? 0;
  return headerBottom.value;
}
// The toasts keep the gap they had under a one-row header at the top of the page.
const toastStackStyle = computed(() => (headerBottom.value > 0 ? { top: `${Math.round(headerBottom.value) + 12}px` } : undefined));
// A wrap changes the header's height without the window changing size (a longer status, a crumb).
// Follows the header element rather than looking once on mount: a bare page has no header, so
// after one the header comes (back) only when the user moves on to a page with the shell.
let headerObserver: ResizeObserver | null = null;
watch(headerRef, (header) => {
  headerObserver?.disconnect();
  headerObserver = null;
  measureHeader();
  if (typeof ResizeObserver === "undefined" || !header) return;
  headerObserver = new ResizeObserver(() => { measureHeader(); });
  headerObserver.observe(header);
}, { flush: "post" });
onUnmounted(() => headerObserver?.disconnect());
// The panel hangs under the burger, wherever the header has put it. Its top used to be a fixed
// 4.4rem, so it lay over the header whenever the banner showed or the header had wrapped.
const navPanelStyle = ref<Record<string, string>>({});
function positionNavPanel(): void {
  const el = burgerRef.value;
  if (!el) return;
  // Under the burger, and under the whole header where it has wrapped onto rows below the burger.
  const top = Math.round(Math.max(el.getBoundingClientRect().bottom + 12, measureHeader())) + 10;
  navPanelStyle.value = { top: `${top}px`, maxHeight: `calc(100dvh - ${top}px - 1rem)` };
}
// The banner comes and goes without a resize.
watch(() => gateway.modelUnreachable, () => {
  void nextTick(() => {
    measureHeader();
    if (navOpen.value) positionNavPanel();
  });
});
// Opening puts the keyboard inside the panel (it is teleported to the end of the page, far from
// the burger in tab order); closing hands it back to the burger, unless something else took it.
watch(navOpen, (open) => {
  if (open) {
    navLevel.value = null;
    positionNavPanel();
    void nextTick(() => navPanelRef.value?.querySelector<HTMLElement>(".app-nav a, .app-nav button")?.focus({ preventScroll: true }));
  } else if (!document.activeElement || document.activeElement === document.body || navPanelRef.value?.contains(document.activeElement)) {
    burgerRef.value?.focus({ preventScroll: true });
  }
});
// A drill-down swaps the panel's content, which takes the focused button with it.
watch(navLevel, () => {
  if (!navOpen.value) return;
  setTimeout(() => navPanelRef.value?.querySelector<HTMLElement>(".app-nav-panel__back, .app-nav a, .app-nav button")?.focus({ preventScroll: true }), 240);
});
// Escape climbs out one step at a time: sub-level, then the panel.
useEscapeToClose(() => navOpen.value, () => {
  if (navLevel.value) navLevel.value = null;
  else navOpen.value = false;
});

const activeGroupItems = computed<NavGroupItem[]>(() => {
  const entry = navEntries.value.find(
    (candidate) => candidate.kind === "group" && candidate.label === navLevel.value,
  );
  return entry && entry.kind === "group" ? entry.items : [];
});

// Claude subscription connect/manage modal (browser OAuth verification).
const showModelConnect = ref(false);
/** From the nav panel: the panel goes first, or the dialog would open underneath it. */
function openModelConnect(): void {
  navOpen.value = false;
  showModelConnect.value = true;
}
function onClaudeConnected(): void {
  notifications.pushLocalNotification({
    title: "Claude subscription connected",
    message: "Use the Local ⇄ Claude switch in the header to run the swarm on Claude.",
    level: "success",
    category: "models",
  });
}

// Far-right account menu (username + sign out, or sign in). The dropdown is
// teleported to <body> and positioned with fixed coords anchored to the button,
// so it escapes the header's stacking context (no z-index fighting with page content).
const accountMenuOpen = ref(false);
const accountBtnRef = ref<HTMLElement | null>(null);
const accountMenuStyle = ref<Record<string, string>>({});
function positionAccountMenu(): void {
  const el = accountBtnRef.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  accountMenuStyle.value = {
    position: "fixed",
    top: `${rect.bottom + 6}px`,
    right: `${Math.max(8, window.innerWidth - rect.right)}px`,
  };
}
function toggleAccountMenu(): void {
  accountMenuOpen.value = !accountMenuOpen.value;
  if (accountMenuOpen.value) void nextTick(positionAccountMenu);
}
function openAccountLogin(): void {
  accountMenuOpen.value = false;
  showLogin.value = true;
}
function signOutFromMenu(): void {
  accountMenuOpen.value = false;
  signOut();
}
// Close the menu on navigation so it never lingers over a new page.
watch(() => $route.path, () => { accountMenuOpen.value = false; });
useEscapeToClose(() => accountMenuOpen.value, () => {
  accountMenuOpen.value = false;
  accountBtnRef.value?.focus({ preventScroll: true });
});

// ── Theme dialog ────────────────────────────────────────────────────────────────────────────
// Palette and typeface are a preference of this browser (stores/theme.ts), not of an account or
// the gateway, yet their only home was the operator-only Settings page: a viewer could not reach
// them at all. The account menu, which everyone has, opens the same picker in a dialog.
const themeOpen = ref(false);
const themeCloseRef = ref<HTMLButtonElement | null>(null);
const themeDialogRef = ref<HTMLElement | null>(null);
function openTheme(): void {
  accountMenuOpen.value = false;
  themeOpen.value = true;
  void nextTick(() => themeCloseRef.value?.focus({ preventScroll: true }));
}
function closeTheme(): void {
  themeOpen.value = false;
  // The menu entry that opened it is gone with its menu; the menu's button takes the focus back.
  accountBtnRef.value?.focus({ preventScroll: true });
}
useEscapeToClose(() => themeOpen.value, closeTheme);
useFocusTrap(themeDialogRef);

/**
 * The top-level nav is small and each entry is either a single RouterLink
 * leaf or a group that drills down into its items.  Operator-only
 * groups disappear entirely for viewers; mixed groups (some items
 * operator-only) filter their children.
 */
interface NavGroupItem {
  to: string;
  label: string;
  /** A few words on what the page holds, beside its name in the group's list. */
  hint?: string;
}
interface NavLeaf {
  kind: "leaf";
  to: string;
  label: string;
  operatorOnly?: boolean;
}
interface NavGroupDef {
  kind: "group";
  label: string;
  items: (NavGroupItem & { operatorOnly?: boolean; adminOnly?: boolean })[];
  operatorOnly?: boolean;
}
type NavEntry = NavLeaf | NavGroupDef;

const allNavEntries: NavEntry[] = [
  { kind: "leaf", to: "/", label: "Chat" },
  {
    kind: "group",
    label: "Live",
    items: [
      { to: "/jobs", label: "Jobs", hint: "Scenes & runs" },
      { to: "/swarm", label: "Swarm", hint: "Active delegations" },
      { to: "/missions", label: "Missions", hint: "Flight recorder", operatorOnly: true },
      { to: "/federation", label: "Federation", hint: "Peer activity" },
    ],
  },
  {
    kind: "group",
    label: "Logs",
    items: [
      { to: "/sessions", label: "Sessions", hint: "Chat history" },
      { to: "/audit", label: "Audit", hint: "Event log" },
    ],
  },
  { kind: "leaf", to: "/memory", label: "Memory" },
  { kind: "leaf", to: "/skills", label: "Skills" },
  { kind: "leaf", to: "/documents", label: "Documents" },
  { kind: "leaf", to: "/knowledge", label: "Knowledge" },
  { kind: "leaf", to: "/catalog", label: "Agent catalog" },
  {
    kind: "group",
    label: "Manage",
    operatorOnly: true,
    items: [
      { to: "/computers", label: "Computers", hint: "Your PCs, through the desktop app", operatorOnly: true },
      { to: "/agents", label: "Agent tuning", hint: "Models & routing" },
      { to: "/models", label: "Models", hint: "Profiles, server facts & probe", operatorOnly: true },
      { to: "/plugins", label: "Plugins", hint: "Third-party tools", operatorOnly: true },
      { to: "/mcp", label: "MCP", hint: "External servers + publish self", operatorOnly: true },
      { to: "/a2a", label: "A2A", hint: "Agent-to-Agent peers", operatorOnly: true },
      { to: "/users", label: "Users", hint: "Accounts & roles", operatorOnly: true, adminOnly: true },
      { to: "/cost", label: "Cost", hint: "Token spend & budgets", operatorOnly: true },
      { to: "/settings", label: "Settings", hint: "Providers & config", operatorOnly: true },
    ],
  },
];

// Filter operator-only entries for viewers.  Unauthenticated users (no
// currentUser) see the full set so the legacy single-operator setup keeps
// working — the routes themselves still gate on auth via the gateway.
/**
 * Extension-contributed nav (docs/fork-boilerplate-plan.md WS4). The registry is
 * populated at BUILD time via import.meta.glob, so a fork drops a directory under
 * src/extensions/ and its entries appear here without editing this shell — the same
 * way its routes already reach the router.
 *
 * `roles` is a display-only convenience (the gateway enforces real access), so an
 * entry that names no roles is visible to everyone.
 */
const extensionNav = computed<NavLeaf[]>(() => {
  const role = auth.currentUser?.role ?? "";
  return extensionNavEntries()
    .filter((entry) => !entry.roles?.length || entry.roles.includes(role))
    .map<NavLeaf>((entry) => ({ kind: "leaf", to: entry.path, label: entry.label }));
});

// Extension-contributed app-wide components, found the same way. The list is fixed at build time,
// so it is read once; the template mounts them through ExtensionShellHost.
const extensionShell = extensionShellComponents();

const navEntries = computed<NavEntry[]>(() => {
  const core: NavEntry[] = !auth.isViewer
    ? allNavEntries
    : allNavEntries
        .filter((entry) => !entry.operatorOnly)
        .map<NavEntry>((entry) => {
          if (entry.kind === "group") {
            const items = entry.items.filter((item) => !item.operatorOnly);
            return { ...entry, items };
          }
          return entry;
        })
        .filter((entry) => entry.kind === "leaf" || entry.items.length > 0);
  // Managing accounts is admin-only at the gateway, so an operator's Users page could only fail.
  // No signed-in user (the legacy single-operator setup) keeps the full set, as above.
  const shown = !auth.currentUser || auth.currentUser.role === "admin"
    ? core
    : core.map<NavEntry>((entry) => (entry.kind === "group" ? { ...entry, items: entry.items.filter((item) => !item.adminOnly) } : entry));
  // Extension entries render after the core ones, already sorted by the registry.
  return [...shown, ...extensionNav.value];
});

/** Whether the page on screen is one of a group's items: the group's button is marked then. */
function groupHoldsCurrentPage(entry: NavGroupDef): boolean {
  return entry.items.some((item) => item.to === $route.path);
}

/**
 * The page on screen, by the name the navigation gives it, with its group. The chat is home and
 * names nothing. Read from the full list: a page a role cannot see in the menu is still a page.
 */
const currentPage = computed<{ group: string | null; label: string } | null>(() => {
  for (const entry of [...allNavEntries, ...extensionNav.value]) {
    if (entry.kind === "leaf") {
      if (entry.to === $route.path && entry.to !== "/") return { group: null, label: entry.label };
    } else {
      const item = entry.items.find((candidate) => candidate.to === $route.path);
      if (item) return { group: entry.label, label: item.label };
    }
  }
  return null;
});
// The browser tab names the page too: with several tabs open they all read the product's name.
watch([currentPage, () => product.name], ([page, name]) => {
  document.title = page ? `${page.label} · ${name}` : name;
}, { immediate: true });

// ── Command palette (Ctrl/Cmd+K) ────────────────────────────────────────────────────────────
// Every page the menu shows this user, and the few actions that are not a page.
const paletteOpen = ref(false);
const paletteShortcut = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";
function openPaletteFromNav(): void {
  navOpen.value = false;
  paletteOpen.value = true;
}
const paletteCommands = computed<PaletteCommand[]>(() => {
  const pages: PaletteCommand[] = [];
  for (const entry of navEntries.value) {
    if (entry.kind === "leaf") pages.push({ id: `go:${entry.to}`, label: entry.label, group: "Go to", to: entry.to });
    else for (const item of entry.items) pages.push({ id: `go:${item.to}`, label: item.label, group: entry.label, hint: item.hint, to: item.to });
  }
  const actions: PaletteCommand[] = [];
  // Only for a connection that may open a session (hello-ok lists what it may call): not a viewer.
  if (gateway.connected && gateway.mayCall("session.create")) {
    actions.push({
      id: "do:new-session", label: "New session", group: "Action", hint: "Start a fresh conversation in the chat", keywords: "chat conversation clear",
      run: () => { void router.push("/").then(() => gateway.createSession()); },
    });
  }
  if (modelPreset.canChange && gateway.connected) {
    actions.push({ id: "do:claude", label: modelPreset.oauthConnected ? "Claude subscription" : "Connect Claude", group: "Action", hint: "Model & subscription", keywords: "anthropic model oauth", run: () => { showModelConnect.value = true; } });
  }
  if (notifications.supported && notifications.permission === "default") {
    actions.push({ id: "do:notifications", label: "Enable notifications", group: "Action", hint: "Let the browser tell you when a turn finishes", run: () => { void enableBrowserNotifications(); } });
  }
  actions.push(signedInUser.value
    ? { id: "do:sign-out", label: "Sign out", group: "Account", hint: currentUser.value?.displayName ?? currentUser.value?.username, run: () => { signOut(); } }
    : { id: "do:sign-in", label: "Sign in", group: "Account", hint: "Switch to a user account", run: () => { showLogin.value = true; } });
  return [...pages, ...actions];
});
function runPaletteCommand(command: PaletteCommand): void {
  paletteOpen.value = false;
  if (command.to) void router.push(command.to);
  else command.run?.();
}
function onPaletteShortcut(event: KeyboardEvent): void {
  if (!isPaletteShortcut(event)) return;
  // Not on a bare page: it has no shell to search, and the key is left to the page.
  if (bareLayout.value) return;
  // Not over the sign-in screen: there is nowhere to go yet.
  if (!gateway.connected && !gateway.reconnecting) return;
  event.preventDefault();
  navOpen.value = false;
  accountMenuOpen.value = false;
  themeOpen.value = false;
  paletteOpen.value = !paletteOpen.value;
}
onMounted(() => window.addEventListener("keydown", onPaletteShortcut));
onUnmounted(() => window.removeEventListener("keydown", onPaletteShortcut));

// Moving on to a bare page closes whatever the shell had open. Nothing of it is drawn there, but an
// open menu or dialog would still answer Escape (useEscapeToClose) over the page, and would be back
// on the way out.
watch(bareLayout, (bare) => {
  if (!bare) return;
  navOpen.value = false;
  accountMenuOpen.value = false;
  paletteOpen.value = false;
  themeOpen.value = false;
  showModelConnect.value = false;
  showLogin.value = false;
});

const connectionLabel = computed(() => {
  if (gateway.connected) return "Connected";
  if (gateway.connecting) return "Connecting…";
  return gateway.reconnecting ? "Reconnecting…" : "Disconnected";
});

function notificationCardClass(level: NotificationLevel): string {
  switch (level) {
    case "success":
      return "border-emerald-500/30";
    case "warn":
      return "border-amber-500/35";
    case "error":
      return "border-red-500/35";
    default:
      return "border-cyan-500/25";
  }
}

function notificationDotClass(level: NotificationLevel): string {
  switch (level) {
    case "success":
      return "bg-emerald-400 shadow-[0_0_14px_rgba(52,211,153,0.55)]";
    case "warn":
      return "bg-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.55)]";
    case "error":
      return "bg-red-400 shadow-[0_0_14px_rgba(248,113,113,0.55)]";
    default:
      return "bg-cyan-400 shadow-[0_0_14px_rgba(34,211,238,0.55)]";
  }
}

const toasts = computed(() => toastsBeside(notifications.items, gateway, needAHand.value));
const { takeDown } = useToldHere(() => onDashboard(notifications.items, toasts.value, gateway, bareLayout.value));

/** A toast's own button: the toast goes, and its action runs. */
function runNotificationAction(item: BrowserNotificationItem): void {
  takeDown(item);
  item.action?.run();
}

/** Open the conversation a notice is about. One that is gone opens in the session list, which says so. */
async function openConversation(item: BrowserNotificationItem): Promise<void> {
  const sessionId = item.sessionId;
  if (!sessionId) return;
  // Not one that took its place meanwhile.
  const dismiss = (): void => {
    if (notifications.items.find(({ id }) => id === item.id) === item) takeDown(item);
  };
  try {
    if (gateway.currentSessionId !== sessionId) await gateway.switchSession(sessionId);
    const failure = await router.push({ path: "/" });
    // Where they stay on the page after all (unsaved changes), what the notice is about still waits.
    if (!isNavigationFailure(failure, NavigationFailureType.aborted)) dismiss();
  } catch {
    dismiss();
    await router.push({ path: "/sessions", query: { sessionId } });
  }
}

function formatNotificationTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Just now";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

async function enableBrowserNotifications(): Promise<void> {
  await notifications.requestPermission();
}

onMounted(() => {
  // OIDC/SSO return: the gateway hands our JWT back in the URL FRAGMENT (never the
  // query — fragments aren't logged or sent to the server). Consume it into the
  // token, or keep a refusal's code for the login modal, then strip the hash so it
  // doesn't linger in the address bar.
  const sso = readSsoReturn(window.location.hash);
  if (sso) {
    if (sso.token) gateway.token = sso.token;
    if (sso.errorCode !== undefined) ssoError.value = sso.errorCode;
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  notifications.syncPermission();
  if (gateway.token) {
    gateway.connect();
    void modelPreset.fetch();
    void modelPreset.fetchOAuthStatus();
  }
  void auth.refreshCurrentUser();
  // Keep the teleported account menu and nav panel anchored to their buttons on resize, and the
  // toasts under the header.
  window.addEventListener("resize", () => {
    measureHeader();
    if (accountMenuOpen.value) positionAccountMenu();
    if (navOpen.value) positionNavPanel();
  });
});

// Re-fetch the current user whenever the connection state flips to
// connected (covers reconnects, token rotations from /api/auth/login).
watch(() => gateway.connected, (now) => {
  if (now) {
    showLogin.value = false; // a successful (re)connect closes a manually-opened modal
    ssoError.value = null;
    void auth.refreshCurrentUser();
    void modelPreset.fetch();
    void modelPreset.fetchOAuthStatus();
  }
});

// In the desktop app the window steps aside while the assistant works on this computer's screen: it
// comes back for what only the person can answer, on whichever page it is.
watch(() => gateway.waitsForMe.join(), (waiting) => {
  if (waiting) desktopBridge()?.needsYou();
});

// A turn can switch the model too ("schalte auf Claude um"): the switch above then shows it.
watch(() => gateway.isLoading, (running) => {
  if (!running) void modelPreset.fetch();
});
</script>

<style>
/* The app shell owns the viewport height so child pages size themselves with
   height:100% / h-full instead of fragile `calc(100vh - <header px>)` math that
   broke whenever the real header height differed or the nav wrapped. 100dvh
   tracks the visible area on mobile (URL bar show/hide); 100vh is the fallback
   for browsers without dvh. Combined with `<main class="flex-1 min-h-0">`, the
   content area is always exactly viewport minus header — no overflow. */
.app-shell {
  height: 100vh;
  height: 100dvh;
}

/* Themed header surface: translucent panel tinted toward the active accent,
   hairline accent border, and a faint top sheen so it reads as a raised bar
   over the canvas rather than a flat gray strip. Repaints with the palette. */
.app-header {
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.04), rgba(255, 255, 255, 0)) ,
    rgba(var(--app-bg), 0.72);
  border-bottom: 1px solid var(--hairline);
  box-shadow: 0 1px 0 rgba(255, 255, 255, 0.03), 0 8px 24px rgba(0, 0, 0, 0.28);
}

/* The connection, read out like an instrument: the label's own small capitals, as the page name
   beside the brand and the names of the chat's controls are set. */
.app-status__label {
  font-family: var(--font-label);
  font-size: 0.62rem;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  white-space: nowrap;
  color: rgba(165, 243, 252, 0.55);
}
.app-status--wait .app-status__label { color: rgb(252, 211, 77); }
.app-status--down .app-status__label { color: rgb(252, 165, 165); }

/* Where you are, beside the brand. */
.app-crumb {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
  font-family: var(--font-label);
  font-size: 0.68rem;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  white-space: nowrap;
}
.app-crumb__sep { color: rgba(var(--logo-cyan), 0.35); }
.app-crumb__group { color: rgba(165, 243, 252, 0.5); }
.app-crumb__page {
  overflow: hidden;
  text-overflow: ellipsis;
  color: rgb(var(--logo-cyan));
  text-shadow: 0 0 14px rgba(var(--logo-cyan), 0.45);
}
@media (max-width: 639px) {
  .app-crumb__group, .app-crumb__sep--inner { display: none; }
}
/* The palette's row at the top of the panel: looks like the field it opens. */
.app-nav-panel__search {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  width: 100%;
  min-height: 2.5rem;
  padding: 0.45rem 0.7rem;
  border-radius: 0.6rem;
  border: 1px solid var(--hairline);
  background: var(--surface-2);
  color: rgb(156, 163, 175);
  font-size: 0.85rem;
  text-align: left;
  cursor: pointer;
  transition: border-color 160ms var(--ease-out), color 160ms var(--ease-out);
}
.app-nav-panel__search:hover,
.app-nav-panel__search:focus-visible {
  border-color: rgba(var(--logo-cyan), 0.5);
  color: rgb(226, 232, 240);
  outline: none;
}
.app-nav-panel__search span { flex: 1 1 auto; }
.app-nav-panel__search kbd {
  font-family: var(--font-label);
  font-size: 0.6rem;
  font-weight: 600;
  letter-spacing: 0.06em;
  padding: 0.15rem 0.4rem;
  border-radius: 0.3rem;
  border: 1px solid var(--hairline);
}
/* A group that holds the page on screen. */
.nav-group__trigger--current {
  border-color: rgba(var(--logo-cyan), 0.28);
  color: rgb(var(--logo-cyan));
}
.app-nav a:focus-visible,
.app-nav button:focus-visible,
.app-nav-panel__back:focus-visible,
.app-nav-panel__subitem:focus-visible {
  outline: 2px solid rgba(var(--logo-cyan), 0.7);
  outline-offset: 2px;
}

/* Burger nav panel: header tools + main nav, summoned on demand.
   Fixed + teleported to <body> so it always paints above page content. */
.app-nav-panel {
  position: fixed;
  right: 0.75rem;
  /* Where the header's lower edge usually is; the real top and height are set from the burger's
     place on screen (positionNavPanel), which moves with the banner and a wrapped header. */
  top: 4.4rem;
  /* above the chat page's round controls (z 220) — the summoned menu always wins */
  z-index: 230;
  width: min(22rem, calc(100vw - 1.5rem));
  max-height: calc(100vh - 5.5rem);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding: 0.9rem;
  border-radius: 0.6rem;
  border: 1px solid var(--hairline);
  background: rgba(var(--app-bg), 0.92);
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
}
.app-nav-panel__meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-family: var(--font-label);
  font-size: 0.62rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.14em;
  color: rgba(165, 243, 252, 0.55);
  padding-bottom: 0.5rem;
  border-bottom: 1px solid var(--hairline);
}

/* Drill-down levels: forward slides in from the right, back from the left. */
.app-nav-panel__level {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
.nav-fwd-enter-active, .nav-fwd-leave-active,
.nav-back-enter-active, .nav-back-leave-active {
  transition: opacity 180ms var(--ease-out), transform 220ms var(--ease-out);
}
.nav-fwd-enter-from  { opacity: 0; transform: translateX(28px); }
.nav-fwd-leave-to    { opacity: 0; transform: translateX(-28px); }
.nav-back-enter-from { opacity: 0; transform: translateX(-28px); }
.nav-back-leave-to   { opacity: 0; transform: translateX(28px); }

.app-nav-panel__back {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  width: 100%;
  font-family: var(--font-label);
  font-size: 0.7rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.13em;
  color: rgb(var(--logo-cyan));
  padding: 0.55rem 0.7rem;
  border-radius: 0.25rem;
  background: rgba(var(--accent-purple), 0.08);
  border: 1px solid rgba(var(--accent-purple), 0.25);
  cursor: pointer;
  transition: background 180ms var(--ease-out);
}
.app-nav-panel__back:hover { background: rgba(var(--accent-purple), 0.16); }

.app-nav-panel__sublist {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}
.app-nav-panel__subitem {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.55rem 0.7rem;
  border-radius: 8px;
  font-size: 0.85rem;
  color: rgb(203 213 225);
  text-decoration: none;
  transition: background-color 120ms ease, color 120ms ease;
}
.app-nav-panel__subitem:hover {
  background: rgba(var(--accent-purple), 0.16);
  color: rgb(241 245 249);
}
.app-nav-panel__subitem--active {
  background: linear-gradient(90deg, rgba(var(--accent-purple), 0.22), rgba(var(--accent-pink), 0.16));
  color: rgb(var(--acc1-200));
}
.app-nav-panel__subitem-hint {
  font-size: 0.7rem;
  color: rgb(148 163 184);
}
.app-nav-panel .app-nav {
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  overflow: visible;
  flex-basis: auto;
  margin: 0;
  padding: 0;
}
.app-nav-panel .app-nav a { justify-content: flex-start; width: 100%; }
.app-nav-panel .app-nav .nav-group__trigger { width: 100%; justify-content: space-between; }

/* Energy line: a slow accent current flowing along the header's lower edge —
   the one continuous "alive" cue of the chrome. background-position only. */
.app-header::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 1px;
  pointer-events: none;
  /* A narrow traveling glint on a faint base line — reads as a current
     passing through, not a constant stripe. */
  background:
    linear-gradient(90deg,
      transparent 40%,
      rgba(var(--accent-purple), 0.5) 46%,
      rgba(var(--logo-cyan), 0.9) 50%,
      rgba(var(--accent-pink), 0.5) 54%,
      transparent 60%) no-repeat,
    linear-gradient(90deg, transparent, rgba(var(--accent-purple), 0.16) 30%, rgba(var(--accent-purple), 0.16) 70%, transparent);
  background-size: 300% 100%, 100% 100%;
  animation: header-current 9s linear infinite;
  opacity: 0.9;
}
@keyframes header-current {
  from { background-position: -150% 0, 0 0; }
  to   { background-position: 250% 0, 0 0; }
}

.toast-enter-active,
.toast-leave-active,
.toast-move {
  transition: opacity 180ms ease, transform 180ms ease;
}

.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translate3d(0, -10px, 0);
}

/* Hide the horizontal scrollbar on the mobile nav — overflow still works
   via touch / wheel, but we don't want a visible bar shrinking the row. */
.app-nav {
  scrollbar-width: none;
}
.app-nav::-webkit-scrollbar {
  display: none;
}
</style>

<script lang="ts">
	import { browser } from '$app/env';
	import { onMount } from 'svelte';
	import { locale } from 'svelte-i18n';
	import { handleOfflineCollectionMessage } from '#lib/offlineCollections.js';

	let { user }: { user: { uuid?: string; id?: string | number } | null | undefined } = $props();
	let server = $state<'checking' | 'reachable' | 'unreachable'>('checking');
	let pending = $state(0);
	let syncing = $state(false);
	let error = $state<string | null>(null);
	let blockedOperationId = $state<string | null>(null);
	let showErrorActions = $state(false);
	let previousAccountKey = $state<string | null>(null);
	let healthCheckInFlight = false;

	const accountKey = $derived(user?.uuid ?? (user?.id ? String(user.id) : null));
	const isCzech = $derived(
		String($locale ?? '')
			.toLowerCase()
			.startsWith('cs')
	);
	const isOffline = $derived(server === 'unreachable');
	const statusText = $derived(
		server === 'checking'
			? isCzech
				? 'Ověřuji dostupnost serveru'
				: 'Checking server availability'
			: isOffline
				? isCzech
					? 'Server není dostupný'
					: 'Server unavailable'
				: syncing
					? isCzech
						? 'Probíhá synchronizace'
						: 'Synchronizing'
					: error
						? isCzech
							? `Synchronizace vyžaduje pozornost: ${error}`
							: `Sync needs attention: ${error}`
						: pending > 0
							? isCzech
								? `Server je dostupný, ${pending} změn čeká na synchronizaci`
								: `Server online, ${pending} changes waiting to sync`
							: isCzech
								? 'Server je dostupný'
								: 'Server online'
	);

	function postToWorker(message: Record<string, unknown>) {
		if (!browser || !('serviceWorker' in navigator)) return;
		const controller = navigator.serviceWorker.controller;
		if (controller) controller.postMessage(message);
		else
			void navigator.serviceWorker.ready.then(() =>
				navigator.serviceWorker.controller?.postMessage(message)
			);
	}

	async function checkServer() {
		if (!browser) {
			server = 'unreachable';
			return;
		}
		if (healthCheckInFlight) return;
		healthCheckInFlight = true;
		const controller = new AbortController();
		const timeout = window.setTimeout(() => controller.abort(), 5_000);
		try {
			const response = await fetch('/health/', {
				cache: 'no-store',
				credentials: 'same-origin',
				headers: { 'X-AdventureLog-Health-Check': '1' },
				signal: controller.signal
			});
			server = response.ok ? 'reachable' : 'unreachable';
		} catch {
			server = 'unreachable';
		} finally {
			window.clearTimeout(timeout);
			healthCheckInFlight = false;
		}
	}

	function retrySync() {
		if (accountKey && pending > 0) {
			postToWorker({ type: 'RETRY_OUTBOX', accountKey });
		}
		showErrorActions = false;
		void checkServer();
	}

	function discardFailedChange() {
		if (!accountKey || !blockedOperationId) return;
		const confirmed = window.confirm(
			isCzech
				? 'Zahodit tuto nesynchronizovanou změnu? Tuto akci nelze vrátit.'
				: 'Discard this unsynchronized change? This cannot be undone.'
		);
		if (!confirmed) return;
		postToWorker({ type: 'DISCARD_FAILED', accountKey, operationId: blockedOperationId });
		showErrorActions = false;
	}

	$effect(() => {
		if (!browser || accountKey === previousAccountKey) return;
		const oldAccountKey = previousAccountKey;
		previousAccountKey = accountKey;
		if (oldAccountKey) postToWorker({ type: 'CLEAR_ACCOUNT', accountKey: oldAccountKey });
		if (accountKey) {
			postToWorker({ type: 'SET_ACCOUNT', accountKey });
			postToWorker({ type: 'FLUSH_OUTBOX', accountKey });
		} else {
			pending = 0;
			error = null;
			blockedOperationId = null;
			syncing = false;
			showErrorActions = false;
		}
	});

	onMount(() => {
		void checkServer();
		const poll = window.setInterval(() => {
			void checkServer().then(() => {
				if (server === 'reachable' && pending > 0 && accountKey) {
					postToWorker({ type: 'FLUSH_OUTBOX', accountKey });
				}
			});
		}, 15_000);
		const onOnline = () => {
			void checkServer();
			if (accountKey) postToWorker({ type: 'FLUSH_OUTBOX', accountKey });
		};
		const onOffline = () => (server = 'unreachable');
		const onControllerChange = () => {
			if (!accountKey) return;
			postToWorker({ type: 'SET_ACCOUNT', accountKey });
			postToWorker({ type: 'FLUSH_OUTBOX', accountKey });
		};
		const onMessage = (event: MessageEvent) => {
			const message = event.data as {
				type?: string;
				accountKey?: string;
				pending?: number;
				detail?: string;
				syncError?: string | null;
				blockedOperationId?: string | null;
			};
			if (message.accountKey && message.accountKey !== accountKey) return;
			void handleOfflineCollectionMessage(message);
			if (message.type === 'offline-queue-updated') {
				pending = message.pending ?? 0;
				blockedOperationId = message.blockedOperationId ?? null;
				if (message.syncError) error = message.syncError;
				else error = null;
			}
			if (message.type === 'offline-sync-start') syncing = true;
			if (message.type === 'offline-sync-finished') syncing = false;
			if (message.type === 'offline-sync-error') {
				error = message.detail ?? 'A queued change needs attention.';
				syncing = false;
			}
			if (message.type === 'offline-account-mismatch') {
				error = message.detail ?? 'This tab belongs to a different signed-in account.';
				syncing = false;
			}
		};
		window.addEventListener('online', onOnline);
		window.addEventListener('offline', onOffline);
		navigator.serviceWorker?.addEventListener('controllerchange', onControllerChange);
		navigator.serviceWorker?.addEventListener('message', onMessage);
		if (accountKey) {
			postToWorker({ type: 'SET_ACCOUNT', accountKey });
			postToWorker({ type: 'FLUSH_OUTBOX', accountKey });
		}

		return () => {
			window.clearInterval(poll);
			window.removeEventListener('online', onOnline);
			window.removeEventListener('offline', onOffline);
			navigator.serviceWorker?.removeEventListener('controllerchange', onControllerChange);
			navigator.serviceWorker?.removeEventListener('message', onMessage);
		};
	});
</script>

<div class="relative">
	<button
		type="button"
		class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-base-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
		class:cursor-wait={syncing}
		title={statusText}
		aria-label={statusText}
		aria-live="polite"
		aria-expanded={Boolean(error && blockedOperationId && showErrorActions)}
		aria-haspopup={error && blockedOperationId ? 'dialog' : undefined}
		onclick={() => {
			if (error && blockedOperationId) showErrorActions = !showErrorActions;
			else retrySync();
		}}
	>
		<span
			class="h-3 w-3 rounded-full ring-2 ring-base-100"
			class:bg-error={isOffline}
			class:bg-success={server === 'reachable' && !(error && !syncing)}
			class:bg-warning={server === 'checking' ||
				(server === 'reachable' && Boolean(error) && !syncing)}
			class:animate-pulse={syncing && server === 'reachable'}
			aria-hidden="true"
		></span>
	</button>

	{#if showErrorActions && error && blockedOperationId}
		<div
			class="absolute right-0 top-full z-50 mt-2 w-72 rounded-box border border-base-300 bg-base-100 p-3 shadow-xl"
			role="dialog"
			aria-label={isCzech ? 'Chyba synchronizace' : 'Synchronization error'}
		>
			<p class="mb-3 text-sm">{error}</p>
			<div class="flex flex-wrap justify-end gap-2">
				<button
					class="btn btn-ghost btn-sm"
					type="button"
					onclick={() => (showErrorActions = false)}
				>
					{isCzech ? 'Zavřít' : 'Close'}
				</button>
				<button class="btn btn-outline btn-sm" type="button" onclick={discardFailedChange}>
					{isCzech ? 'Zahodit' : 'Discard'}
				</button>
				<button class="btn btn-primary btn-sm" type="button" onclick={retrySync}>
					{isCzech ? 'Zkusit znovu' : 'Retry'}
				</button>
			</div>
		</div>
	{/if}
</div>

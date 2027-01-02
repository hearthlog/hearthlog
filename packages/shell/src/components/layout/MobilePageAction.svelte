<script lang="ts">
	import type { Snippet } from 'svelte';
	import CommandOnly from '@hearthlog/ui/components/commands/CommandOnly.svelte';

	let {
		children,
		hideWhenModalOpen = false,
		isModalOpen = false,
		hidden = false,
		layout = 'pill'
	}: {
		children: Snippet;
		/** Set while a drawer/scanner/dialog from this page is open. */
		hideWhenModalOpen?: boolean;
		isModalOpen?: boolean;
		/** Set while another surface (for example a selection bar) owns the mobile action area. */
		hidden?: boolean;
		/** `pill` floats a compact CTA at the bottom-right; `bar` spans full-width like Health's thumb bar. */
		layout?: 'pill' | 'bar';
	} = $props();

	// Use the rendered label width so even a short action folds over the full duration.
	function measureLabel(node: HTMLElement) {
		const label = node.querySelector<HTMLElement>('.stor-action-label');
		if (!label || !document.documentElement.hasAttribute('data-stor-motion')) return;
		const measure = () => {
			if (label.scrollWidth) label.style.setProperty('--stor-label-size', label.scrollWidth + 'px');
		};
		const changes = new MutationObserver(measure);
		changes.observe(label, { childList: true, subtree: true, characterData: true });
		measure();
		window.addEventListener('resize', measure);
		return () => {
			window.removeEventListener('resize', measure);
			changes.disconnect();
		};
	}

	const isHidden = $derived(hidden || (hideWhenModalOpen && isModalOpen));

	// Any scroll (the page or its list) shrinks a pill with a `.stor-action-label` to its icon until it rests.
	let moving = $state(false);
	$effect(() => {
		let rest: ReturnType<typeof setTimeout> | undefined;
		const onScroll = () => {
			moving = true;
			clearTimeout(rest);
			rest = setTimeout(() => (moving = false), 500);
		};
		document.addEventListener('scroll', onScroll, { capture: true, passive: true });
		return () => {
			clearTimeout(rest);
			document.removeEventListener('scroll', onScroll, { capture: true });
		};
	});
</script>

{#if !isHidden}
	<CommandOnly>
		<div {@attach measureLabel} class="stor-mobile-action lg:hidden" data-layout={layout} data-moving={moving ? '' : undefined}>
			{@render children()}
		</div>
	</CommandOnly>
{/if}

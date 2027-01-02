<script lang="ts">
    // Fixture for tests/refused-close.spec.ts: an owner that may answer a close request by staying open.
    import ConfirmDialog from '@hearthlog/ui/components/ConfirmDialog.svelte';
    import Drawer from '@hearthlog/ui/components/Drawer.svelte';
    import Modal from '@hearthlog/ui/components/Modal.svelte';

    let panel = $state(false);
    let dialog = $state(false);
    let over = $state(false);
    let question = $state(false);
    let refuse = $state(false);
    let asked = $state(0);

    function answer(close: () => void) {
        asked += 1;
        if (!refuse) close();
    }
</script>

<div class="flex flex-wrap items-center gap-3 p-4">
    <button type="button" onclick={() => (panel = true)}>Open panel</button>
    <button type="button" onclick={() => (dialog = true)}>Open window</button>
    <button type="button" onclick={() => (question = true)}>Open question</button>
    <label><input type="checkbox" bind:checked={refuse} /> Refuse to close</label>
    <output data-testid="asked">{asked}</output>
</div>

<Drawer show={panel} title="Panel" onClose={() => answer(() => (panel = false))}>
    <label>Panel draft <input type="text" /></label>
    <button type="button" onclick={() => (over = true)}>Open window over panel</button>
    <button type="button" onclick={() => (refuse = false)}>Allow closing the panel</button>
</Drawer>

<Modal show={dialog} title="Window" onClose={() => answer(() => (dialog = false))}>
    <label>Window draft <input type="text" /></label>
    <button type="button" onclick={() => (refuse = false)}>Allow closing the window</button>
</Modal>

<!-- Mounted only while open, so its `show` never turns false. -->
{#if over}
    <Modal show title="Over" onClose={() => answer(() => (over = false))}>
        <label><input type="checkbox" bind:checked={refuse} /> Refuse to close this window</label>
    </Modal>
{/if}

<ConfirmDialog
    show={question}
    title="Question"
    onConfirm={() => {}}
    onCancel={() => answer(() => (question = false))}
/>

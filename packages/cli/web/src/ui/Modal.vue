<script setup lang="ts">
import { onMounted, useId, useTemplateRef } from 'vue';
import Button from './Button.vue';

const props = defineProps<{ title: string; busy?: boolean; wide?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const dialog = useTemplateRef('dialog');
const titleId = useId();
let previousFocus: HTMLElement | null = null;

onMounted(() => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  dialog.value?.showModal();
});

function close() {
  if (props.busy) return;
  dialog.value?.close();
  emit('close');
  previousFocus?.focus();
}
</script>

<template>
  <dialog ref="dialog" :aria-labelledby="titleId" class="modal" :class="{ 'modal-wide': wide }" @cancel.prevent="close">
    <header class="panel-head">
      <h2 :id="titleId" tabindex="-1" autofocus>{{ title }}</h2>
      <Button variant="ghost" size="sm" :disabled="busy" @click="close">关闭</Button>
    </header>
    <div class="modal-body"><slot /></div>
  </dialog>
</template>

<script setup lang="ts">
// Derived from the shadcn-vue New York input with Vue's native model binding.
import type { HTMLAttributes } from 'vue';
import { cn } from './classes';

const props = defineProps<{ class?: HTMLAttributes['class'] }>();
const model = defineModel<string>();
</script>

<template>
  <input v-model="model" data-slot="input" :class="cn('control', props.class)">
</template>

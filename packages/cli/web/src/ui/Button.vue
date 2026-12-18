<script setup lang="ts">
// Derived from the shadcn-vue New York button. This console uses native text buttons.
import { cva } from 'class-variance-authority';
import type { HTMLAttributes } from 'vue';
import { cn } from './classes';

const props = withDefaults(defineProps<{
  variant?: 'default' | 'outline' | 'ghost' | 'destructive';
  size?: 'default' | 'sm';
  type?: 'button' | 'submit';
  class?: HTMLAttributes['class'];
}>(), { type: 'button' });

const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/90',
        outline: 'border border-input bg-panel text-foreground hover:bg-accent',
        ghost: 'text-muted-foreground hover:bg-accent hover:text-foreground',
        destructive: 'bg-destructive text-white hover:bg-destructive/90',
      },
      size: { default: 'h-9 px-4', sm: 'h-8 px-2.5' },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);
</script>

<template>
  <button :type="type" data-slot="button" :class="cn(buttonVariants({ variant, size }), props.class)">
    <slot />
  </button>
</template>

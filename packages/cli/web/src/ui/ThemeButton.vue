<script setup lang="ts">
import Button from './Button.vue';
import { useTheme } from './theme';
const { dark, toggleTheme } = useTheme();
</script>

<template>
  <Button variant="outline" size="sm" @click="toggleTheme">{{ dark ? '浅色主题' : '深色主题' }}</Button>
</template>

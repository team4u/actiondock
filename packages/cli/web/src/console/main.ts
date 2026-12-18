import { createApp } from 'vue';
import { initTheme } from '../ui/theme';
import '../style.css';
import ConsoleApp from './ConsoleApp.vue';

initTheme();
createApp(ConsoleApp).mount('#app');

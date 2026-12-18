import { createApp } from 'vue';
import { initTheme } from '../ui/theme';
import '../style.css';
import SecretApp from './SecretApp.vue';

initTheme();
createApp(SecretApp).mount('#app');

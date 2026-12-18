import { createRoot } from 'react-dom/client';
import { UiLocaleProvider } from '../ui';
import '../style.css';
import { SecretApp } from './SecretApp';

createRoot(document.getElementById('root')!).render(<UiLocaleProvider locale="zh-CN"><SecretApp /></UiLocaleProvider>);

import { createRoot } from 'react-dom/client';
import { UiLocaleProvider } from '../ui';
import '../style.css';
import '../ui/style-nonce';
import { ConsoleApp } from './ConsoleApp';

createRoot(document.getElementById('root')!).render(<UiLocaleProvider locale="zh-CN"><ConsoleApp /></UiLocaleProvider>);

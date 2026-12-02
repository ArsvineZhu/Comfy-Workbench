import { createApp } from 'vue'
import '@prompt-ide-ui/tokens.css'
import '@prompt-ide-ui/primitives.css'
import './style.css'
import App from './App.vue'

const savedTheme = localStorage.getItem('comfy-studio-theme')
const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches
document.documentElement.dataset.pieTheme = savedTheme === 'dark' || savedTheme === 'light'
  ? savedTheme
  : systemDark ? 'dark' : 'light'

createApp(App).mount('#app')

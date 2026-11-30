import { app } from '../../scripts/app.js'
import { api } from '../../scripts/api.js'
import { ComfyWidgets } from '../../scripts/widgets.js'
import { registerPromptIDE } from './comfy/extension'
import { configureHttp } from './http'
import stylesheet from './styles.css?url&no-inline'

const link = document.createElement('link')
link.rel = 'stylesheet'
link.href = stylesheet
document.head.append(link)

configureHttp(api.fetchApi.bind(api))
registerPromptIDE({ app, api, widgets: ComfyWidgets })

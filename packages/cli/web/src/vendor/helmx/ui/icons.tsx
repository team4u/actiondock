import type { CSSProperties } from 'react'
import type { LucideIcon } from 'lucide-react'
import Activity from 'lucide-react/icons/activity'
import AlertCircle from 'lucide-react/icons/alert-circle'
import AlertTriangle from 'lucide-react/icons/alert-triangle'
import AlignCenter from 'lucide-react/icons/align-center'
import AlignLeft from 'lucide-react/icons/align-left'
import AlignRight from 'lucide-react/icons/align-right'
import Archive from 'lucide-react/icons/archive'
import ArrowDown from 'lucide-react/icons/arrow-down'
import ArrowDownToLine from 'lucide-react/icons/arrow-down-to-line'
import ArrowLeft from 'lucide-react/icons/arrow-left'
import ArrowRight from 'lucide-react/icons/arrow-right'
import ArrowUp from 'lucide-react/icons/arrow-up'
import ArrowUpRight from 'lucide-react/icons/arrow-up-right'
import AtSign from 'lucide-react/icons/at-sign'
import Bell from 'lucide-react/icons/bell'
import BellOff from 'lucide-react/icons/bell-off'
import Bold from 'lucide-react/icons/bold'
import BookOpen from 'lucide-react/icons/book-open'
import BookmarkPlus from 'lucide-react/icons/bookmark-plus'
import Bot from 'lucide-react/icons/bot'
import Boxes from 'lucide-react/icons/boxes'
import Check from 'lucide-react/icons/check'
import CheckCircle2 from 'lucide-react/icons/check-circle-2'
import CheckSquare from 'lucide-react/icons/check-square'
import ChevronDown from 'lucide-react/icons/chevron-down'
import ChevronLeft from 'lucide-react/icons/chevron-left'
import ChevronRight from 'lucide-react/icons/chevron-right'
import ChevronUp from 'lucide-react/icons/chevron-up'
import ChevronsUpDown from 'lucide-react/icons/chevrons-up-down'
import Circle from 'lucide-react/icons/circle'
import CircleQuestionMark from 'lucide-react/icons/circle-question-mark'
import CircleSlash from 'lucide-react/icons/circle-slash'
import Slash from 'lucide-react/icons/slash'
import Clock from 'lucide-react/icons/clock'
import Code2 from 'lucide-react/icons/code-2'
import Columns2 from 'lucide-react/icons/columns-2'
import Copy from 'lucide-react/icons/copy'
import CornerDownLeft from 'lucide-react/icons/corner-down-left'
import CornerDownRight from 'lucide-react/icons/corner-down-right'
import CornerUpLeft from 'lucide-react/icons/corner-up-left'
import Cpu from 'lucide-react/icons/cpu'
import Delete from 'lucide-react/icons/delete'
import Download from 'lucide-react/icons/download'
import Edit3 from 'lucide-react/icons/edit-3'
import Eraser from 'lucide-react/icons/eraser'
import ExternalLink from 'lucide-react/icons/external-link'
import Eye from 'lucide-react/icons/eye'
import EyeOff from 'lucide-react/icons/eye-off'
import File from 'lucide-react/icons/file'
import FileCode from 'lucide-react/icons/file-code'
import FileDiff from 'lucide-react/icons/file-diff'
import FileText from 'lucide-react/icons/file-text'
import Folder from 'lucide-react/icons/folder'
import FolderOpen from 'lucide-react/icons/folder-open'
import Gauge from 'lucide-react/icons/gauge'
import GitBranch from 'lucide-react/icons/git-branch'
import GitCommitHorizontal from 'lucide-react/icons/git-commit-horizontal'
import GitCompare from 'lucide-react/icons/git-compare'
import GitFork from 'lucide-react/icons/git-fork'
import GitPullRequest from 'lucide-react/icons/git-pull-request'
import Globe from 'lucide-react/icons/globe'
import GripVertical from 'lucide-react/icons/grip-vertical'
import HardDrive from 'lucide-react/icons/hard-drive'
import Hash from 'lucide-react/icons/hash'
import Heading1 from 'lucide-react/icons/heading-1'
import Heading2 from 'lucide-react/icons/heading-2'
import Heading3 from 'lucide-react/icons/heading-3'
import History from 'lucide-react/icons/history'
import Home from 'lucide-react/icons/home'
import Inbox from 'lucide-react/icons/inbox'
import Info from 'lucide-react/icons/info'
import Italic from 'lucide-react/icons/italic'
import Key from 'lucide-react/icons/key'
import Keyboard from 'lucide-react/icons/keyboard'
import Laptop from 'lucide-react/icons/laptop'
import Layers from 'lucide-react/icons/layers'
import LayoutGrid from 'lucide-react/icons/layout-grid'
import LayoutList from 'lucide-react/icons/layout-list'
import Lightbulb from 'lucide-react/icons/lightbulb'
import Link from 'lucide-react/icons/link'
import Link2 from 'lucide-react/icons/link-2'
import List from 'lucide-react/icons/list'
import ListFilter from 'lucide-react/icons/list-filter'
import ListOrdered from 'lucide-react/icons/list-ordered'
import ListTree from 'lucide-react/icons/list-tree'
import Loader2 from 'lucide-react/icons/loader-2'
import Lock from 'lucide-react/icons/lock'
import Maximize2 from 'lucide-react/icons/maximize-2'
import Menu from 'lucide-react/icons/menu'
import MessageCircle from 'lucide-react/icons/message-circle'
import MessageSquare from 'lucide-react/icons/message-square'
import MessageSquareWarning from 'lucide-react/icons/message-square-warning'
import Minimize2 from 'lucide-react/icons/minimize-2'
import Minus from 'lucide-react/icons/minus'
import Monitor from 'lucide-react/icons/monitor'
import Moon from 'lucide-react/icons/moon'
import MoonStar from 'lucide-react/icons/moon-star'
import MoreHorizontal from 'lucide-react/icons/more-horizontal'
import Network from 'lucide-react/icons/network'
import NotebookPen from 'lucide-react/icons/notebook-pen'
import OctagonAlert from 'lucide-react/icons/octagon-alert'
import Package from 'lucide-react/icons/package'
import PanelRight from 'lucide-react/icons/panel-right'
import PanelRightClose from 'lucide-react/icons/panel-right-close'
import PanelRightOpen from 'lucide-react/icons/panel-right-open'
import PanelsTopLeft from 'lucide-react/icons/panels-top-left'
import Paperclip from 'lucide-react/icons/paperclip'
import Pin from 'lucide-react/icons/pin'
import PinOff from 'lucide-react/icons/pin-off'
import Play from 'lucide-react/icons/play'
import Plug from 'lucide-react/icons/plug'
import Plus from 'lucide-react/icons/plus'
import Puzzle from 'lucide-react/icons/puzzle'
import Quote from 'lucide-react/icons/quote'
import RefreshCw from 'lucide-react/icons/refresh-cw'
import RotateCcw from 'lucide-react/icons/rotate-ccw'
import RotateCw from 'lucide-react/icons/rotate-cw'
import Rows3 from 'lucide-react/icons/rows-3'
import Save from 'lucide-react/icons/save'
import Search from 'lucide-react/icons/search'
import Send from 'lucide-react/icons/send'
import Server from 'lucide-react/icons/server'
import Settings from 'lucide-react/icons/settings'
import Shield from 'lucide-react/icons/shield'
import ShieldAlert from 'lucide-react/icons/shield-alert'
import Sliders from 'lucide-react/icons/sliders'
import Sparkles from 'lucide-react/icons/sparkles'
import Square from 'lucide-react/icons/square'
import Star from 'lucide-react/icons/star'
import Strikethrough from 'lucide-react/icons/strikethrough'
import Sun from 'lucide-react/icons/sun'
import Table from 'lucide-react/icons/table'
import Terminal from 'lucide-react/icons/terminal'
import Trash2 from 'lucide-react/icons/trash-2'
import Upload from 'lucide-react/icons/upload'
import User from 'lucide-react/icons/user'
import Users from 'lucide-react/icons/users'
import Webhook from 'lucide-react/icons/webhook'
import WifiOff from 'lucide-react/icons/wifi-off'
import Workflow from 'lucide-react/icons/workflow'
import WrapText from 'lucide-react/icons/wrap-text'
import Wrench from 'lucide-react/icons/wrench'
import X from 'lucide-react/icons/x'
import Zap from 'lucide-react/icons/zap'
import ZoomIn from 'lucide-react/icons/zoom-in'
import ZoomOut from 'lucide-react/icons/zoom-out'

const ICON_MAP = {
  sparkles: Sparkles, bot: Bot, boxes: Boxes, layout: PanelsTopLeft, globe: Globe, terminal: Terminal,
  shield: Shield, 'shield-alert': ShieldAlert, network: Network, clock: Clock, webhook: Webhook,
  check: Check, 'check-circle': CheckCircle2, 'check-square': CheckSquare, x: X,
  'alert-triangle': AlertTriangle, 'alert-circle': AlertCircle, play: Play, square: Square,
  'git-branch': GitBranch, 'git-commit': GitCommitHorizontal, 'git-compare': GitCompare, 'git-fork': GitFork,
  file: File, 'file-text': FileText, 'file-code': FileCode, 'file-diff': FileDiff,
  cpu: Cpu, 'hard-drive': HardDrive, laptop: Laptop, server: Server, search: Search, settings: Settings,
  puzzle: Puzzle, plugin: Puzzle, plugins: Puzzle, plug: Plug, plus: Plus,
  'trash-2': Trash2, trash: Trash2, archive: Archive, eye: Eye, 'eye-off': EyeOff,
  'refresh-cw': RefreshCw, 'rotate-ccw': RotateCcw, 'rotate-cw': RotateCw,
  folder: Folder, 'folder-open': FolderOpen, home: Home, paperclip: Paperclip, pin: Pin, 'pin-off': PinOff,
  send: Send, sliders: Sliders, 'chevron-right': ChevronRight, 'chevron-left': ChevronLeft,
  'chevron-down': ChevronDown, 'chevron-up': ChevronUp, 'chevrons-up-down': ChevronsUpDown,
  columns: Columns2, 'panel-right': PanelRight, 'panel-right-close': PanelRightClose, 'panel-right-open': PanelRightOpen,
  copy: Copy, edit: Edit3, 'edit-3': Edit3, workflow: Workflow, wrench: Wrench, zap: Zap,
  key: Key, keyboard: Keyboard, 'at-sign': AtSign, lock: Lock, layers: Layers, loader: Loader2,
  activity: Activity, bell: Bell, 'bell-off': BellOff, sun: Sun, moon: Moon, monitor: Monitor, system: Monitor,
  more: MoreHorizontal, 'more-horizontal': MoreHorizontal, minus: Minus, delete: Delete,
  download: Download, upload: Upload, maximize: Maximize2, 'maximize-2': Maximize2, menu: Menu,
  minimize: Minimize2, 'minimize-2': Minimize2, 'zoom-in': ZoomIn, 'zoom-out': ZoomOut,
  'external-link': ExternalLink, 'arrow-down': ArrowDown, 'arrow-down-to-line': ArrowDownToLine,
  'arrow-left': ArrowLeft, 'arrow-right': ArrowRight, 'arrow-up': ArrowUp, 'arrow-up-right': ArrowUpRight,
  'bookmark-plus': BookmarkPlus, eraser: Eraser, 'grip-vertical': GripVertical, 'help-circle': CircleQuestionMark,
  history: History, link: Link, 'link-2': Link2, package: Package, user: User, users: Users,
  'git-pull-request': GitPullRequest, 'corner-down-left': CornerDownLeft, 'corner-down-right': CornerDownRight,
  'corner-up-left': CornerUpLeft, 'message-circle': MessageCircle, 'message-square': MessageSquare,
  'message-square-warning': MessageSquareWarning, lightbulb: Lightbulb, 'octagon-alert': OctagonAlert,
  code: Code2, circle: Circle, 'circle-slash': CircleSlash, slash: Slash,
  'layout-grid': LayoutGrid, 'layout-list': LayoutList, 'rows-3': Rows3, 'list-filter': ListFilter,
  'list-tree': ListTree, outline: ListTree, info: Info, 'moon-star': MoonStar, save: Save, gauge: Gauge,
  'wrap-text': WrapText, 'book-open': BookOpen, 'notebook-pen': NotebookPen, hash: Hash, inbox: Inbox,
  star: Star, table: Table, 'wifi-off': WifiOff, 'heading-1': Heading1, 'heading-2': Heading2,
  'heading-3': Heading3, bold: Bold, italic: Italic, strikethrough: Strikethrough, list: List,
  'list-ordered': ListOrdered, quote: Quote, 'align-left': AlignLeft, 'align-center': AlignCenter, 'align-right': AlignRight,
} as const satisfies Record<string, LucideIcon>

export type HelmxIconName = keyof typeof ICON_MAP

export interface HelmxIconProps {
  name?: HelmxIconName | (string & {})
  size?: number
  className?: string
  style?: CSSProperties
}

export function HelmxIcon({ name, size = 14, className, style }: HelmxIconProps) {
  const key = (name ?? 'circle').toLowerCase().trim()
  const Comp = Object.hasOwn(ICON_MAP, key) ? (ICON_MAP as Record<string, LucideIcon>)[key]! : Circle
  return <Comp size={size} strokeWidth={1.75} className={className} style={style} />
}

declare module 'virtual:ungen-inspect' {
  import type { Inspected_Module } from '../src/vite'
  export const modules: Readonly<Record<string, Inspected_Module>>
}

import React from 'react'
import { TeamDesk } from './teamDesk.jsx'
export function TeamApp({ ctx = {}, localDemo = false }) {
  return <TeamDesk ctx={ctx} localDemo={localDemo} />
}

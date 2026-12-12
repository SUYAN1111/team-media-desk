import { defineTask } from './common.js'

export default defineTask({
  "id": "T8",
  "revision": 3,
  "name": "视频脚本与分镜",
  "tier": "large",
  "vision": "none",
  "input": "需求、比例、时长、受众、用料表",
  "instructions": "逐镜写画面、景别与运镜、旁白、字幕、音效音乐、时长和画面来源。来源为实拍、生图关键帧或外部工具。总时长与各镜之和相差不超过 10%，旁白约每秒 4 字。需生图的镜头给关键帧提示词。没有音乐授权资料时标为待补。",
  "prohibitions": "不交付关键帧图片，不引用未提供的素材。",
  "output": {
    "main": "{shots:[{visual,voiceover,seconds,source,assets[],prompt?,camera?,subtitle?,audio?}],totalSeconds}。source 只能是 实拍、生图关键帧、外部工具；每镜口播字数不超过 seconds 的 4 倍；各镜 seconds 之和与 totalSeconds 相差不超过一成；生图关键帧必须写 prompt；assets 只填用料表 files 中的文件 id。"
  },
  "fallback": "保留已有分镜并提示成员补全"
})

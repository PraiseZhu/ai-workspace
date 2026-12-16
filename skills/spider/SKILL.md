---
name: spider
description: 浏览器自动化与网页抓取。通过 Playwright MCP 导航网站、提取内容、截图、模拟设备。当用户需要爬取网页、竞品分析、截图或浏览器自动化时使用。关键词：爬取、抓取、截图、网页、竞品分析、scrape、crawl、screenshot、browse。
category: integration
priority: normal
tools_used:
  - CallMcpTool
  - Shell
project: global
---

# Spider

## Description
This skill enables browser automation and web scraping using the Playwright MCP server. It provides capabilities for navigating websites, extracting content, taking screenshots, and simulating various devices for competitive analysis and market research.

## When to Use
- User wants to scrape web content or collect data from websites
- User needs to take screenshots of web pages
- User wants to monitor competitor websites or game platforms
- User needs to test website appearance on different devices
- Keywords: 爬取, 抓取, 截图, 网页, 竞品分析, scrape, crawl, screenshot, browse

## Instructions

### Primary Tool
Use the `user-playwright` MCP server tools for browser automation.

### Core Tools Summary

| Tool | Purpose | Most Common Use |
|------|---------|-----------------|
| `playwright_navigate` | Open web page | Start browsing |
| `playwright_get_visible_text` | Extract all text | Scrape content |
| `playwright_screenshot` | Capture page | Save visual evidence |
| `playwright_click` | Click element | Navigate/interact |
| `playwright_fill` | Input text | Search/login |
| `playwright_resize` | Device emulation | Mobile testing |

### Navigation Tools

#### playwright_navigate
Opens a web page in the browser.

| Parameter | Required | Default | Description |
|-----------|----------|---------|-------------|
| `url` | ✅ | - | The URL to navigate to |
| `browserType` | ❌ | chromium | Browser engine (chromium/firefox/webkit) |
| `headless` | ❌ | false | Run browser without UI |
| `width` | ❌ | 1280 | Viewport width in pixels |
| `height` | ❌ | 720 | Viewport height in pixels |

#### playwright_go_back
Navigate to previous page in browser history.

#### playwright_go_forward
Navigate to next page in browser history.

### Screenshot & Export Tools

#### playwright_screenshot
Capture screenshot of the page or specific element.

| Parameter | Required | Default | Description |
|-----------|----------|---------|-------------|
| `name` | ✅ | - | Name for the screenshot |
| `fullPage` | ❌ | false | Capture entire scrollable page |
| `selector` | ❌ | - | CSS selector for specific element |
| `savePng` | ❌ | false | Save as PNG file |

#### playwright_save_as_pdf
Save the current page as a PDF document.

| Parameter | Required | Default | Description |
|-----------|----------|---------|-------------|
| `outputPath` | ✅ | - | Directory to save PDF |
| `filename` | ❌ | page.pdf | PDF file name |

### Content Extraction Tools

#### playwright_get_visible_text
Get all visible text content from the current page. **Best for web scraping.**

#### playwright_get_visible_html
Get HTML content of the page.

| Parameter | Required | Default | Description |
|-----------|----------|---------|-------------|
| `selector` | ❌ | - | Limit to specific container |
| `removeScripts` | ❌ | true | Remove script tags |
| `maxLength` | ❌ | 20000 | Maximum characters |

### Interaction Tools

#### playwright_click
Click an element on the page.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `selector` | ✅ | CSS selector for element |

#### playwright_fill
Fill text into an input field.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `selector` | ✅ | CSS selector for input |
| `value` | ✅ | Text to enter |

#### playwright_hover
Hover over an element.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `selector` | ✅ | CSS selector for element |

#### playwright_press_key
Press a keyboard key.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `key` | ✅ | Key name (Enter, Tab, ArrowDown, etc.) |

### Device Emulation

#### playwright_resize
Resize viewport or emulate device. **Supports 143 real devices!**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `device` | ❌ | Device preset name |
| `orientation` | ❌ | portrait or landscape |
| `width` | ❌ | Custom width in pixels |
| `height` | ❌ | Custom height in pixels |

**Popular Device Presets:**
- iPhone: iPhone 13, iPhone 14 Pro, iPhone SE
- iPad: iPad Pro 11, iPad Mini, iPad Air
- Android: Pixel 7, Galaxy S24, Galaxy Tab
- Desktop: Desktop Chrome, Desktop Firefox, Desktop Safari

## Examples

### Basic Web Scraping
```
User: 帮我爬取 TapTap 上原神的评分
Action: 
1. playwright_navigate: url="https://www.taptap.cn/app/168332"
2. playwright_get_visible_text: (extract all content)
3. Parse rating from the text content
```

### Screenshot Competitor Page
```
User: 截取 Steam 上黑神话悟空的商店页面
Action:
1. playwright_navigate: url="https://store.steampowered.com/app/2358720"
2. playwright_screenshot: name="wukong_store", fullPage=true, savePng=true
```

### Mobile Device Testing
```
User: 用 iPhone 模式查看这个网页
Action:
1. playwright_resize: device="iPhone 13"
2. playwright_screenshot: name="mobile_view"
```

## Game Producer Use Cases

### 竞品分析 (Competitor Analysis)
```
1. 打开竞品游戏的 TapTap/Steam 页面
2. 获取评分、评论数、更新日志
3. 截图存档
4. 用手机模式查看移动端效果
```

### 玩家反馈收集 (Player Feedback)
```
1. 打开游戏论坛/贴吧页面
2. 爬取帖子标题和内容
3. 翻页收集更多数据
4. 整理成结构化报告
```

### UI 适配检查 (UI Adaptation)
```
1. 打开游戏官网
2. 切换到 iPhone 13 模式截图
3. 切换到 iPad 模式截图
4. 切换到桌面模式截图
5. 对比不同设备显示效果
```

## Notes
- First use will auto-download browser (~100-200MB)
- CSS selectors are required for interactions - ask AI to analyze page structure if needed
- Some websites have anti-scraping measures
- Always comply with website terms of service

## 任务完成后关闭浏览器

每次 Playwright 任务结束都调用 `playwright_close`，否则浏览器进程会一直占着资源。

```
1. playwright_navigate → 打开页面
2. 执行任务（截图、爬取等）
3. playwright_close → 关闭浏览器
```

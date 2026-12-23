import { PuppeteerExtraPlugin } from 'puppeteer-extra-plugin';
import type { Browser, Page, Locator } from 'playwright-core';
import { envBool } from '../utils.js';

export interface HumanBehaviorOptions {
  /** 最小延迟时间(毫秒) */
  delayMin?: number;
  /** 最大延迟时间(毫秒) */
  delayMax?: number;
  /** 点击位置随机抖动范围(像素) */
  jitter?: number;
  /** 鼠标移动最小步数 */
  moveStepsMin?: number;
  /** 鼠标移动最大步数 */
  moveStepsMax?: number;
  /** 双击间隔时间(毫秒) */
  doubleClickInterval?: number;
  /** 右键点击概率(0-1) */
  rightClickProbability?: number;
}

type Box = { x: number; y: number; width: number; height: number };

/**
 * 人类行为模拟器
 * 模拟真实用户的鼠标移动、点击、拖拽等交互行为。
 * 重构要点：
 * 1. 使用 WeakSet 防止 onBrowser + onPageCreated 重复修补同一页面。
 * 2. 合并 page.locator 修补为单层包装（原实现嵌套 5 层，导致每次 locator() 均产生 5x 闭包开销）。
 * 3. 合并 page.click 左/右键修补，消除重复包装。
 * 4. 仅在 _DEBUG_HUMAN=1 时打印高频交互日志，减少 stdout I/O 开销。
 */
class HumanBehaviorPlugin extends PuppeteerExtraPlugin {
  private mousePositions = new WeakMap<Page, { x: number; y: number }>();
  private patchedPages = new WeakSet<Page>();
  private readonly debugLog = envBool('_DEBUG_HUMAN', false);

  constructor(opts?: HumanBehaviorOptions) {
    super(opts);
  }

  get name() {
    return 'human-behavior';
  }

  get defaults(): Required<HumanBehaviorOptions> {
    return {
      delayMin: 100,
      delayMax: 800,
      jitter: 5,
      moveStepsMin: 8,
      moveStepsMax: 15,
      doubleClickInterval: 150,
      rightClickProbability: 0.05,
    };
  }

  private log(...args: unknown[]) {
    if (this.debugLog) {
      console.log(...args);
    }
  }

  private generateHumanDelay(min: number, max: number): number {
    const useShortDelay = Math.random() < 0.7;
    if (useShortDelay) {
      const base = Math.pow(Math.random(), 1.8);
      return min + base * (max * 0.5 - min);
    }
    const base = 0.6 + Math.random() * 0.4;
    return max * 0.5 + base * (max - max * 0.5);
  }

  private calculateInteractionPosition(box: Box, jitter: number): { x: number; y: number } {
    const paddingX = box.width * 0.15;
    const paddingY = box.height * 0.15;

    const centerX = box.x + box.width / 2;
    const centerY = box.y + box.height / 2;

    const effectiveWidth = box.width - paddingX * 2;
    const effectiveHeight = box.height - paddingY * 2;

    const offsetX = (Math.random() - 0.5) * effectiveWidth * 0.4;
    const offsetY = (Math.random() - 0.5) * effectiveHeight * 0.4;

    const jitterX = (Math.random() - 0.5) * jitter;
    const jitterY = (Math.random() - 0.5) * jitter;

    return {
      x: Math.max(
        box.x + paddingX,
        Math.min(box.x + box.width - paddingX, centerX + offsetX + jitterX),
      ),
      y: Math.max(
        box.y + paddingY,
        Math.min(box.y + box.height - paddingY, centerY + offsetY + jitterY),
      ),
    };
  }

  private async simulateHumanMouseMove(
    page: Page,
    targetX: number,
    targetY: number,
    opts: Required<HumanBehaviorOptions>,
  ): Promise<void> {
    const moveSteps =
      opts.moveStepsMin +
      Math.floor(Math.random() * Math.max(1, opts.moveStepsMax - opts.moveStepsMin));

    const currentPos = this.mousePositions.get(page) || { x: 0, y: 0 };
    this.log(
      `🖱️ 鼠标从 (${currentPos.x.toFixed(1)}, ${currentPos.y.toFixed(1)}) 移动至 (${targetX.toFixed(1)}, ${targetY.toFixed(1)})，步数: ${moveSteps}`,
    );

    await page.mouse.move(targetX, targetY, { steps: moveSteps });
    this.mousePositions.set(page, { x: targetX, y: targetY });
  }

  private initializePageMousePosition(page: Page): void {
    if (!this.mousePositions.has(page)) {
      this.mousePositions.set(page, { x: 0, y: 0 });
      page.once('close', () => {
        this.mousePositions.delete(page);
      });
    }
  }

  private async performHumanLeftClick(
    page: Page,
    box: Box,
    opts: Required<HumanBehaviorOptions>,
  ): Promise<void> {
    const targetPos = this.calculateInteractionPosition(box, opts.jitter);
    await this.simulateHumanMouseMove(page, targetPos.x, targetPos.y, opts);
    await page.waitForTimeout(60 + Math.random() * 180);
    await page.mouse.down({ button: 'left' });
    await page.waitForTimeout(90 + Math.random() * 140);
    await page.mouse.up({ button: 'left' });
    await page.waitForTimeout(40 + Math.random() * 80);
  }

  private async performHumanRightClick(
    page: Page,
    box: Box,
    opts: Required<HumanBehaviorOptions>,
  ): Promise<void> {
    const targetPos = this.calculateInteractionPosition(box, opts.jitter);
    await this.simulateHumanMouseMove(page, targetPos.x, targetPos.y, opts);
    await page.waitForTimeout(100 + Math.random() * 200);
    await page.mouse.down({ button: 'right' });
    await page.waitForTimeout(120 + Math.random() * 180);
    await page.mouse.up({ button: 'right' });
    await page.waitForTimeout(80 + Math.random() * 120);
  }

  private async performHumanDoubleClick(
    page: Page,
    box: Box,
    opts: Required<HumanBehaviorOptions>,
  ): Promise<void> {
    const targetPos = this.calculateInteractionPosition(box, opts.jitter);
    await this.simulateHumanMouseMove(page, targetPos.x, targetPos.y, opts);
    await page.waitForTimeout(50 + Math.random() * 100);

    await page.mouse.down({ button: 'left' });
    await page.waitForTimeout(30 + Math.random() * 50);
    await page.mouse.up({ button: 'left' });

    await page.waitForTimeout(opts.doubleClickInterval);

    await page.mouse.down({ button: 'left' });
    await page.waitForTimeout(20 + Math.random() * 40);
    await page.mouse.up({ button: 'left' });
  }

  private async performHumanDrag(
    page: Page,
    startBox: Box,
    endBox: Box,
    opts: Required<HumanBehaviorOptions>,
  ): Promise<void> {
    const startPos = this.calculateInteractionPosition(startBox, opts.jitter);
    const endPos = this.calculateInteractionPosition(endBox, opts.jitter);

    await this.simulateHumanMouseMove(page, startPos.x, startPos.y, opts);
    await page.waitForTimeout(80 + Math.random() * 120);
    await page.mouse.down({ button: 'left' });

    const dragSteps = 10 + Math.floor(Math.random() * 10);
    await page.mouse.move(endPos.x, endPos.y, { steps: dragSteps });
    await page.waitForTimeout(50 + Math.random() * 100);
    await page.mouse.up({ button: 'left' });
    await page.waitForTimeout(60 + Math.random() * 90);
  }

  private async performHumanHover(
    page: Page,
    box: Box,
    opts: Required<HumanBehaviorOptions>,
  ): Promise<void> {
    const targetPos = this.calculateInteractionPosition(box, opts.jitter);
    await this.simulateHumanMouseMove(page, targetPos.x, targetPos.y, opts);
    await page.waitForTimeout(500 + Math.random() * 1500);
  }

  private async performHumanFill(
    page: Page,
    box: Box,
    value: string,
    opts: Required<HumanBehaviorOptions>,
  ): Promise<void> {
    await this.performHumanLeftClick(page, box, opts);

    await page.keyboard.down('Control');
    await page.keyboard.press('A');
    await page.keyboard.up('Control');
    await page.waitForTimeout(50 + Math.random() * 100);

    for (let i = 0; i < value.length; i++) {
      await page.keyboard.type(value[i], {
        delay: 50 + Math.random() * 150,
      });

      if (Math.random() < 0.02) {
        await page.keyboard.press('Backspace');
        await page.waitForTimeout(100 + Math.random() * 200);
        await page.keyboard.type(value[i], {
          delay: 50 + Math.random() * 150,
        });
      }
    }
  }

  /**
   * 修补页面的所有交互方法（幂等：同一 Page 只修补一次）
   */
  private patchAllInteractionMethods(
    page: Page,
    opts: Required<HumanBehaviorOptions>,
  ): void {
    if (this.patchedPages.has(page)) return;
    this.patchedPages.add(page);

    this.initializePageMousePosition(page);
    this.patchPageMethods(page, opts);
    this.patchLocatorMethods(page, opts);
  }

  private patchPageMethods(page: Page, opts: Required<HumanBehaviorOptions>): void {
    const originalClick = page.click.bind(page);
    const originalDblclick = page.dblclick.bind(page);
    const originalHover = page.hover.bind(page);
    const originalDragTo = page.dragAndDrop.bind(page);
    const originalTap = page.tap.bind(page);
    const originalFill = page.fill.bind(page);
    const originalSelectOption = page.selectOption.bind(page);
    const originalCheck = page.check.bind(page);
    const originalUncheck = page.uncheck.bind(page);

    page.click = async (selector: string, options: any = {}): Promise<void> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const box = await page.locator(selector).boundingBox();
      if (box) {
        if (options?.button === 'right' || Math.random() < opts.rightClickProbability) {
          await this.performHumanRightClick(page, box, opts);
        } else {
          await this.performHumanLeftClick(page, box, opts);
        }
        return;
      }
      return originalClick(selector, options);
    };

    page.dblclick = async (selector: string, options?: any): Promise<void> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const box = await page.locator(selector).boundingBox();
      if (box) {
        await this.performHumanDoubleClick(page, box, opts);
        return;
      }
      return originalDblclick(selector, options);
    };

    page.hover = async (selector: string, options?: any): Promise<void> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const box = await page.locator(selector).boundingBox();
      if (box) {
        await this.performHumanHover(page, box, opts);
        return;
      }
      return originalHover(selector, options);
    };

    page.dragAndDrop = async (
      source: string,
      target: string,
      options?: any,
    ): Promise<void> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const [sourceBox, targetBox] = await Promise.all([
        page.locator(source).boundingBox(),
        page.locator(target).boundingBox(),
      ]);
      if (sourceBox && targetBox) {
        await this.performHumanDrag(page, sourceBox, targetBox, opts);
        return;
      }
      return originalDragTo(source, target, options);
    };

    page.tap = async (selector: string): Promise<void> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const box = await page.locator(selector).boundingBox();
      if (box) {
        const targetPos = this.calculateInteractionPosition(box, opts.jitter);
        await page.waitForTimeout(100 + Math.random() * 200);
        await page.touchscreen.tap(targetPos.x, targetPos.y);
        return;
      }
      return originalTap(selector);
    };

    page.fill = async (selector: string, value: string, options?: any): Promise<void> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const box = await page.locator(selector).boundingBox();
      if (box) {
        await this.performHumanFill(page, box, value, opts);
        return;
      }
      return originalFill(selector, value, options);
    };

    page.selectOption = async (
      selector: string,
      values: string | any[] | any,
      options?: any,
    ): Promise<string[]> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const box = await page.locator(selector).boundingBox();
      if (box) {
        await this.performHumanLeftClick(page, box, opts);
        await page.waitForTimeout(200 + Math.random() * 300);
      }
      return originalSelectOption(selector, values, options);
    };

    page.check = async (selector: string, options?: any): Promise<void> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const box = await page.locator(selector).boundingBox();
      if (box) {
        await this.performHumanLeftClick(page, box, opts);
        return;
      }
      return originalCheck(selector, options);
    };

    page.uncheck = async (selector: string, options?: any): Promise<void> => {
      await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
      const box = await page.locator(selector).boundingBox();
      if (box) {
        await this.performHumanLeftClick(page, box, opts);
        return;
      }
      return originalUncheck(selector, options);
    };
  }

  /**
   * 单层包装 page.locator，避免原先 5 层嵌套包装造成的性能与内存损耗。
   */
  private patchLocatorMethods(
    page: Page,
    opts: Required<HumanBehaviorOptions>,
  ): void {
    const originalLocator = page.locator.bind(page);

    page.locator = ((...args: Parameters<Page['locator']>) => {
      const locator = originalLocator(...args);

      const origClick = locator.click.bind(locator);
      const origDblclick = locator.dblclick.bind(locator);
      const origHover = locator.hover.bind(locator);
      const origTap = locator.tap.bind(locator);
      const origFill = locator.fill.bind(locator);

      locator.click = async (options?: any) => {
        await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
        const box = await locator.boundingBox().catch(() => null);
        if (box) {
          if (options?.button === 'right' || Math.random() < opts.rightClickProbability) {
            await this.performHumanRightClick(page, box, opts);
          } else {
            await this.performHumanLeftClick(page, box, opts);
          }
          return;
        }
        return origClick(options);
      };

      locator.dblclick = async (options?: any) => {
        await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
        const box = await locator.boundingBox().catch(() => null);
        if (box) {
          await this.performHumanDoubleClick(page, box, opts);
          return;
        }
        return origDblclick(options);
      };

      locator.hover = async (options?: any) => {
        await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
        const box = await locator.boundingBox().catch(() => null);
        if (box) {
          await this.performHumanHover(page, box, opts);
          return;
        }
        return origHover(options);
      };

      locator.tap = async (options?: any) => {
        await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
        const box = await locator.boundingBox().catch(() => null);
        if (box) {
          const targetPos = this.calculateInteractionPosition(box, opts.jitter);
          await page.waitForTimeout(100 + Math.random() * 200);
          await page.touchscreen.tap(targetPos.x, targetPos.y);
          return;
        }
        return origTap(options);
      };

      locator.fill = async (value: string, options?: any) => {
        await page.waitForTimeout(this.generateHumanDelay(opts.delayMin, opts.delayMax));
        const box = await locator.boundingBox().catch(() => null);
        if (box) {
          await this.performHumanFill(page, box, value, opts);
          return;
        }
        return origFill(value, options);
      };

      return locator;
    }) as Page['locator'];
  }

  async onBrowser(browser: Browser): Promise<void> {
    this.log('🔧 开始修补浏览器页面交互方法...');

    browser.contexts().forEach((context) => {
      context.pages().forEach((page) => {
        this.patchAllInteractionMethods(
          page,
          this.opts as Required<HumanBehaviorOptions>,
        );
      });

      context.on('page', (page) => {
        this.patchAllInteractionMethods(
          page,
          this.opts as Required<HumanBehaviorOptions>,
        );
      });
    });
  }

  async onPageCreated(page: Page): Promise<void> {
    this.log('📄 新页面创建，应用人类行为模拟');
    this.patchAllInteractionMethods(
      page,
      this.opts as Required<HumanBehaviorOptions>,
    );
  }
}

export default function createHumanBehaviorPlugin(
  pluginConfig?: HumanBehaviorOptions,
) {
  return new HumanBehaviorPlugin(pluginConfig);
}

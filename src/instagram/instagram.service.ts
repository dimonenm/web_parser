import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import puppeteer, { Browser, Page } from 'puppeteer';
import * as path from 'path';
import * as fs from 'fs';
import {
  deley,
  formatDuration,
  getGridAnchorCount,
  saveJsonFile,
  setAuthCookies,
  waitForImagesLoaded,
  waitForNetworkIdleSafe,
} from './instagram.utils';
import {
  IDownloadedPosts,
  IPost,
  IStatusData,
} from './instagram.interfaces';

// Селектор якоря поста в сетке профиля
const GRID_ANCHORS =
  'div.xg7h5cd a[href*="/p/"], div.xg7h5cd a[href*="/reel/"]';

/** Якорь поста, который сейчас виден в экране. */
interface IGridAnchor {
  type: 'p' | 'reel';
  shortCode: string;
  picUrls: string[]; // превью из сетки — используется для reel
}

@Injectable()
export class InstagramService {
  private feedLoadTimeout = 180000;
  private imageLoadTimeout = 60000;
  private modalLoadTimeout = 30000;
  private scrollWaitTimeout = 15000;
  private scrollStepDelay = 250;
  private maxStableRounds = 5;
  private maxGalleryRuntime = 3 * 60 * 60 * 1000;

  // Состояние обработки галереи
  private status: IStatusData = this.createIdleStatus();
  mainDir = path.join(process.cwd(), 'uploads');

  getPostsStatus(): IStatusData {
    const { startedAt, finishedAt } = this.status;
    const status: IStatusData = {
      ...this.status,
      elapsedMs: startedAt ? (finishedAt ?? Date.now()) - startedAt : 0,
    };
    console.log('Posts Status was send', {
      id: status.id,
      current: status.current,
      total: status.total,
      running: status.running,
    });
    return status;
  }

  private createIdleStatus(): IStatusData {
    return {
      id: '',
      running: false,
      current: 0,
      total: 0,
      scanned: 0,
      round: 0,
      lastShortCode: null,
      startedAt: null,
      finishedAt: null,
      elapsedMs: 0,
      error: null,
    };
  }

  private patchStatus(patch: Partial<IStatusData>): void {
    this.status = { ...this.status, ...patch };
  }

  private async settleFeed(page: Page): Promise<void> {
    await waitForNetworkIdleSafe(page, { timeout: this.feedLoadTimeout });
    await waitForImagesLoaded(page, 'div.xg7h5cd', {
      timeout: this.imageLoadTimeout,
    });
  }

  private async gotoProfile(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: this.feedLoadTimeout,
      });
    } catch (e) {
      console.log('Ошибка загрузки страницы:', (e as Error).message);
    }
    try {
      await page.waitForSelector(GRID_ANCHORS, {
        timeout: this.feedLoadTimeout,
      });
    } catch {
      console.warn('Сетка постов не появилась, пробуем продолжить.');
    }
    await this.settleFeed(page);
  }

  /**
   * Медленный шаг прокрутки: экран проходится дробными шажками,
   * чтобы Instagram успевал отрендерить превью и посты не были проскочены.
   */
  private async scrollSlowly(page: Page): Promise<void> {
    const innerHeight = await page.evaluate(() => window.innerHeight);
    const step = Math.max(120, Math.round(innerHeight / 4));

    for (let i = 0; i < 4; i++) {
      await page.mouse.wheel({ deltaY: step });
      await deley(this.scrollStepDelay);
    }
  }

  /**
   * Якоря постов, которые сейчас в вьюпорте и ещё не обработаны.
   */
  private getVisibleAnchors(
    page: Page,
    processed: Set<string>,
  ): Promise<IGridAnchor[]> {
    return page.evaluate(
      (selector: string, done: string[]) => {
        const doneSet = new Set(done);
        const viewportHeight = window.innerHeight;
        const result: IGridAnchor[] = [];

        const anchors =
          document.querySelectorAll<HTMLAnchorElement>(selector);

        for (const a of anchors) {
          const href = a.getAttribute('href');
          const match = href?.match(/\/(p|reel|reels|tv)\/([^/?#]+)/);
          if (!match) continue;

          const shortCode = match[2];
          if (doneSet.has(shortCode)) continue;

          // Берём только то, что реально в экране (в т.ч. частично)
          const rect = a.getBoundingClientRect();
          if (rect.bottom < 0 || rect.top > viewportHeight) continue;

          const picUrls = Array.from(
            a.querySelectorAll<HTMLImageElement>('div._aagu img'),
          )
            .map((img) => img.currentSrc || img.src)
            .filter((src) => Boolean(src));

          result.push({
            type: match[1] === 'p' ? 'p' : 'reel',
            shortCode,
            picUrls,
          });
        }

        return result;
      },
      GRID_ANCHORS,
      [...processed],
    );
  }

  /**
   * Reel — берём превью прямо из сетки, модалку не открываем.
   */
  private async collectReelPreview(
    page: Page,
    anchor: IGridAnchor,
  ): Promise<IPost | null> {
    let picUrls = anchor.picUrls;

    // Превью могло не дорендериться — подтягиваем по якорю
    if (picUrls.length === 0) {
      await page.evaluate((code: string) => {
        document
          .querySelector<HTMLAnchorElement>(
            `div.xg7h5cd a[href*="/${code}"]`,
          )
          ?.scrollIntoView({ block: 'center' });
      }, anchor.shortCode);

      await waitForImagesLoaded(
        page,
        `div.xg7h5cd a[href*="/${anchor.shortCode}"]`,
        { timeout: this.imageLoadTimeout },
      );

      picUrls = await page.evaluate(
        (code: string) =>
          Array.from(
            document.querySelectorAll<HTMLImageElement>(
              `div.xg7h5cd a[href*="/${code}"] div._aagu img`,
            ),
          )
            .map((img) => img.currentSrc || img.src)
            .filter((src) => Boolean(src)),
        anchor.shortCode,
      );
    }

    if (picUrls.length === 0) {
      console.warn(`Reel ${anchor.shortCode}: превью не найдено`);
      return null;
    }

    console.log(
      `  reel ${anchor.shortCode}: превью ${picUrls.length}, скачиваем`,
    );

    return {
      type: anchor.type,
      shortCode: anchor.shortCode,
      picUrls,
    };
  }

  /**
   * Закрывает модалку и возвращает страницу на прежнюю позицию скролла.
   */
  private async closeModal(page: Page, scrollY: number): Promise<void> {
    await page.keyboard.press('Escape');
    await page
      .waitForFunction(() => !document.querySelector('div[role="dialog"]'), {
        timeout: this.modalLoadTimeout,
        polling: 200,
      })
      .catch(() => {});

    await page.evaluate((y: number) => window.scrollTo(0, y), scrollY);
    await deley(300);
  }

  /**
   * Пост типа «p» — открываем модалку и проходимся по галерее карусели.
   */
  private async openPostAndCollectCarousel(
    page: Page,
    shortCode: string,
  ): Promise<IPost | null> {
    const postStart = Date.now();

    const clicked = await page.evaluate((code: string) => {
      const a = document.querySelector<HTMLAnchorElement>(
        `div.xg7h5cd a[href*="/p/${code}"]`,
      );
      if (!a) return false;
      a.click();
      return true;
    }, shortCode);

    if (!clicked) {
      console.warn(`Якорь не найден для ${shortCode}`);
      return null;
    }

    try {
      await page.waitForSelector('div[role="dialog"]', {
        timeout: this.modalLoadTimeout,
      });
    } catch {
      console.warn(`Модалка не открылась для ${shortCode}`);
      return null;
    }

    await waitForImagesLoaded(page, 'div[role="dialog"]', {
      timeout: this.imageLoadTimeout,
    });

    if (!page.url().includes(shortCode)) {
      console.warn(`URL не содержит shortCode для ${shortCode}`);
      return null;
    }

    const imgCount = await page.evaluate(
      () => document.querySelectorAll('div._acnb').length,
    );
    console.log(`Пост ${shortCode}: слайдов = ${imgCount}`);

    const picsurl: string[] = [];
    const seenSrc = new Set<string>();

    const collectSrc = async (): Promise<void> => {
      const srcs = await page.evaluate(() => {
        const carouselImgs = document.querySelectorAll<HTMLImageElement>(
          'ul img.x5yr21d.xu96u03.x10l6tqk.x13vifvy.x87ps6o.xh8yej3',
        );
        if (carouselImgs.length > 0) {
          return Array.from(carouselImgs).map((el) => el.currentSrc || el.src);
        }
        const singleImgs = document.querySelectorAll<HTMLImageElement>(
          'div[role="dialog"] img.xu96u03',
        );
        return Array.from(singleImgs).map((el) => el.currentSrc || el.src);
      });

      for (const src of srcs) {
        if (src && !seenSrc.has(src)) {
          seenSrc.add(src);
          picsurl.push(src);
        }
      }
    };

    await collectSrc();

    for (let slide = 1; slide < imgCount; slide++) {
      const before = picsurl.length;

      const nextExists = await page.evaluate(() => {
        const next = document.querySelector<HTMLButtonElement>(
          'button._afxw._al46._al47',
        );
        if (!next) return false;
        next.click();
        return true;
      });

      if (!nextExists) break;

      await waitForImagesLoaded(page, 'div[role="dialog"]', {
        timeout: this.imageLoadTimeout,
      });
      await collectSrc();

      if (picsurl.length === before) {
        await waitForNetworkIdleSafe(page, {
          timeout: this.imageLoadTimeout,
        });
        await collectSrc();
      }
    }

    console.log(
      `  picsurl: ${picsurl.length}, время: ${formatDuration(Date.now() - postStart)}`,
    );

    return {
      type: 'p',
      shortCode,
      picUrls: picsurl,
    };
  }

  /**
   * Единственный проход по ленте: медленно скроллим и сразу проставляем посты.
   */
  private async crawlFeed(page: Page, postCount: number): Promise<IPost[]> {
    const posts: IPost[] = [];
    const processed = new Set<string>();
    const startedAt = Date.now();
    const maxScrolls = Math.ceil(postCount / 3) + 200;
    let stableRounds = 0;

    console.log('--- Проход по ленте ---');

    for (let step = 0; step < maxScrolls; step++) {
      this.patchStatus({ round: step + 1 });

      // Всё, что видно в текущем экране и ещё не обработано
      const anchors = await this.getVisibleAnchors(page, processed);

      for (const anchor of anchors) {
        if (processed.has(anchor.shortCode)) continue;
        processed.add(anchor.shortCode);

        const scrollY = await page.evaluate(() => window.scrollY);
        let post: IPost | null = null;

        try {
          post =
            anchor.type === 'p'
              ? await this.openPostAndCollectCarousel(page, anchor.shortCode)
              : await this.collectReelPreview(page, anchor);
        } catch (e) {
          console.warn(
            `Пост ${anchor.shortCode} (${anchor.type}): ${(e as Error).message}`,
          );
        } finally {
          // Модалку закрываем и возвращаем скролл даже при ошибке
          if (anchor.type === 'p') {
            await this.closeModal(page, scrollY);
          }
        }

        if (post) {
          posts.push(post);
          console.log(
            `Обработан ${post.shortCode} (${post.type}), ${post.picUrls.length} картинок`,
          );
        }

        this.patchStatus({
          current: posts.length,
          scanned: processed.size,
          lastShortCode: anchor.shortCode,
        });
      }

      if (postCount > 0 && posts.length >= postCount) {
        console.log(`Достигнут postCount: ${posts.length}/${postCount}`);
        break;
      }

      if (Date.now() - startedAt > this.maxGalleryRuntime) {
        console.warn('Превышен лимит времени обработки галереи');
        break;
      }

      // Медленный шаг прокрутки + ожидание нового контента
      const anchorsBefore = await getGridAnchorCount(page);
      await this.scrollSlowly(page);
      await waitForNetworkIdleSafe(page, {
        timeout: this.scrollWaitTimeout,
        idleTime: 1500,
      });
      await waitForImagesLoaded(page, 'div.xg7h5cd', {
        timeout: this.scrollWaitTimeout,
      });
      const anchorsAfter = await getGridAnchorCount(page);

      stableRounds = anchorsAfter > anchorsBefore ? 0 : stableRounds + 1;

      console.log(
        `Скролл ${step + 1}: постов ${posts.length}/${postCount}, якорей ${anchorsAfter}`,
      );

      // Конец ленты: несколько шагов без роста сетки
      if (stableRounds >= this.maxStableRounds) {
        console.log(
          `Лента исчерпана после ${step + 1} шагов (постов ${posts.length})`,
        );
        break;
      }
    }

    return posts;
  }

  async getAllPostsFromGallary(id: string): Promise<string> {
    const url = `https://www.instagram.com/${id}/`;
    const galleryStart = Date.now();

    this.status = {
      ...this.createIdleStatus(),
      id,
      running: true,
      startedAt: galleryStart,
    };

    let browser: Browser | null = null;
    let page: Page | null = null;

    try {
      browser = await puppeteer.launch({ headless: true });
      await setAuthCookies(browser);
      page = await browser.newPage();

      // Не качаем видео/шрифты — picUrls берутся из DOM
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const type = req.resourceType();
        if (type === 'media' || type === 'font') {
          req.abort().catch(() => {});
        } else {
          req.continue().catch(() => {});
        }
      });

      await page.setDefaultNavigationTimeout(this.feedLoadTimeout);
      await page.setViewport({ width: 1280, height: 800 });

      await this.gotoProfile(page, url);

      try {
        await page.waitForSelector('div:nth-child(1) > span > span > span', {
          timeout: 10000,
        });
      } catch {
        console.warn('Селектор количества постов не найден.');
      }

      const postCount: number = await page.evaluate((): number => {
        const elem = document.querySelector<HTMLSpanElement>(
          'div:nth-child(1) > span > span > span',
        );
        if (elem) {
          const digits = elem.innerText.replace(/\D/g, '');
          return digits ? Number(digits) : 0;
        }
        return 0;
      });

      console.log('postCount: ', postCount);
      this.patchStatus({ total: postCount });

      const posts = await this.crawlFeed(page, postCount);

      if (postCount > 0 && posts.length < postCount) {
        console.warn(
          `Собрано ${posts.length} из ${postCount} — лента прокручена не полностью`,
        );
      }

      console.log('Итого постов с картинками:', posts.length);
      console.log(
        `Общее время обработки галереи: ${formatDuration(Date.now() - galleryStart)}`,
      );

      if (posts.length) {
        saveJsonFile(this.mainDir, `${id}_Gallery`, posts);
      }

      return JSON.stringify(posts);
    } catch (e) {
      this.patchStatus({ error: (e as Error).message });
      throw e;
    } finally {
      await browser?.close().catch(() => {});
      this.patchStatus({ running: false, finishedAt: Date.now() });
    }
  }

  async getAllDownloadedPosts(): Promise<IDownloadedPosts[]> {
    let fileNames: string[] = [];
    try {
      fileNames = await fs.promises.readdir(this.mainDir);
    } catch (e) {
      console.warn(`Папка ${this.mainDir} недоступна: ${(e as Error).message}`);
      return [];
    }

    const galleryFiles = fileNames.filter((name) =>
      name.endsWith('_Gallery.json'),
    );
    const downloadedPosts: IDownloadedPosts[] = [];

    for (const fileName of galleryFiles) {
      const filePath = path.join(this.mainDir, fileName);
      const id = fileName.replace(/_Gallery\.json$/, '');

      try {
        const rawData = await fs.promises.readFile(filePath, 'utf-8');
        const posts: IPost[] = JSON.parse(rawData);
        const firstPicUrl = posts?.[0]?.picUrls?.[0];
        if (!id || !firstPicUrl) continue;

        downloadedPosts.push({
          id,
          firstPicUrl,
          postsCount: Array.isArray(posts) ? posts.length : 0,
        });
      } catch (e) {
        console.warn(
          `Не удалось прочитать ${filePath}: ${(e as Error).message}`,
        );
      }
    }

    return downloadedPosts;
  }

  async getDownloadedPosts(id: string): Promise<IPost[]> {
    const safeId = path.basename(id ?? '');
    if (!safeId) return [];

    const filePath = path.join(this.mainDir, `${safeId}_Gallery.json`);

    try {
      const rawData = await fs.promises.readFile(filePath, 'utf-8');
      const posts: unknown = JSON.parse(rawData);
      return Array.isArray(posts) ? (posts as IPost[]) : [];
    } catch (e) {
      console.warn(`Не удалось прочитать ${filePath}: ${(e as Error).message}`);
      return [];
    }
  }

  async deleteDownloadedPosts(
    id: string,
  ): Promise<{ id: string; deleted: boolean }> {
    const safeId = path.basename(id ?? '');
    if (!safeId) throw new BadRequestException('id не передан');

    const filePath = path.join(this.mainDir, `${safeId}_Gallery.json`);

    try {
      await fs.promises.rm(filePath, { force: true });
    } catch (e) {
      console.warn(`Не удалось удалить ${filePath}: ${(e as Error).message}`);
      throw new InternalServerErrorException('Не удалось удалить файл галереи');
    }

    return { id: safeId, deleted: true };
  }
}
import {
    DEFAULT_BILIBILI_TV_TRAILER_CACHE_PATH,
    DEFAULT_BILIBILI_TV_TRAILER_OVERRIDES_PATH,
    DEFAULT_BILIBILI_TV_TRAILER_SEARCH_SUFFIX,
    DEFAULT_BILIBILI_TV_TRAILER_UP_MID
} from '../lib/bilibili-trailers.mjs';

function hasRegion(item, region) {
    const subtitle = item?.card_subtitle || item?.info || '';
    return subtitle.includes(region);
}

export function isVarietyTv(item) {
    const genres = Array.isArray(item?.genres) ? item.genres : [];
    return genres.some((genre) => [10764, 10767].includes(Number(genre?.id)) ||
        /综艺|真人秀|脱口秀/.test(typeof genre === 'string' ? genre : genre?.name || '')) ||
        /综艺|真人秀|脱口秀/.test(item?.card_subtitle || item?.info || '');
}

export function createCategorySpecs({ endOfCurrentYear, minDate = '2025-01-01', tvArchiveMinDate = '2020-01-01' }) {
    // 剧集分类（中日韩美）按 tvArchiveMinDate 往回多捞几年；电影/综艺保持「近期新作」窗口。
    const createTvSpec = ({ id, label, doubanSlug, region, country, extraTmdbParams = {}, itemMinDate = minDate }) => ({
        id,
        label,
        kind: 'tv',
        latestCount: 18,
        latestSelectionMode: 'current_quarter_all',
        minDate: itemMinDate,
        latestPath: `json/${id}_latest.json`,
        completePath: `json/${id}_complete.json`,
        doubanSources: [{ slug: doubanSlug, includeItem: (item) => hasRegion(item, region) }],
        tmdb: {
            discoverPath: '/discover/tv',
            detailPath: '/tv',
            params: {
                language: 'zh-CN',
                sort_by: 'first_air_date.desc',
                'first_air_date.gte': itemMinDate,
                'first_air_date.lte': endOfCurrentYear,
                with_origin_country: country,
                include_null_first_air_dates: 'false',
                'vote_count.gte': '5',
                ...extraTmdbParams
            }
        }
    });

    const tvCn = createTvSpec({
        id: 'tv_cn',
        label: '国产剧',
        doubanSlug: 'tv_domestic',
        region: '中国大陆',
        country: 'CN',
        itemMinDate: tvArchiveMinDate,
        extraTmdbParams: { with_original_language: 'zh' }
    });
    tvCn.doubanSources.push({ slug: 'tv_hot', includeItem: (item) => hasRegion(item, '中国大陆') });
    tvCn.doubanSources.push({ slug: 'tv_real_time_hotest', includeItem: (item) => hasRegion(item, '中国大陆') });
    tvCn.doubanSources.forEach((source) => {
        source.includeItem = (item) => hasRegion(item, '中国大陆') && !isVarietyTv(item);
    });
    tvCn.includeCatalogItem = (item) => !isVarietyTv(item);
    tvCn.trailerSource = {
        mid: DEFAULT_BILIBILI_TV_TRAILER_UP_MID,
        cacheRelativePath: DEFAULT_BILIBILI_TV_TRAILER_CACHE_PATH,
        overridesRelativePath: DEFAULT_BILIBILI_TV_TRAILER_OVERRIDES_PATH,
        searchSuffix: DEFAULT_BILIBILI_TV_TRAILER_SEARCH_SUFFIX,
        sourceSlug: `bilibili_up_${DEFAULT_BILIBILI_TV_TRAILER_UP_MID}`,
        searchFromCatalog: true,
        searchFromCatalogCacheRelativePath: '.cache/bilibili/tv-cn-search-from-catalog.json'
    };

    const movieCn = {
        id: 'movie_cn',
        label: '院线电影',
        kind: 'movie',
        latestCount: 24,
        minDate,
        latestPath: 'json/movie_cn_latest.json',
        completePath: 'json/movie_cn_complete.json',
        doubanSources: [
            { slug: 'movie_showing' },
            { slug: 'movie_soon' },
            { slug: 'movie_latest', totalLimit: 200 }
        ],
        trailerSource: {
            mid: '8465957',
            cacheRelativePath: '.cache/bilibili/up-8465957-videos.json',
            overridesRelativePath: 'scripts/data/movie_cn_trailer_overrides.json',
            searchSuffix: '乌鸦预告片',
            sourceSlug: 'bilibili_up_8465957'
        },
        tmdb: {
            discoverPath: '/discover/movie',
            detailPath: '/movie',
            params: {
                language: 'zh-CN',
                sort_by: 'primary_release_date.desc',
                'release_date.gte': minDate,
                'release_date.lte': endOfCurrentYear,
                region: 'CN',
                with_release_type: '2|3',
                include_adult: 'false',
                include_video: 'false',
                'vote_count.gte': '5'
            }
        }
    };

    const varietyCn = createTvSpec({
        id: 'tv_cn_variety',
        label: '综艺',
        doubanSlug: 'tv_variety_show',
        region: '中国大陆',
        country: 'CN',
        extraTmdbParams: {
            with_original_language: 'zh',
            with_genres: '10764|10767'
        }
    });
    for (const slug of ['tv_hot', 'tv_real_time_hotest']) {
        varietyCn.doubanSources.push({ slug, includeItem: (item) => hasRegion(item, '中国大陆') && isVarietyTv(item) });
    }

    return [
        tvCn,
        createTvSpec({ id: 'tv_kr', label: '韩剧', doubanSlug: 'tv_korean', region: '韩国', country: 'KR', itemMinDate: tvArchiveMinDate }),
        createTvSpec({ id: 'tv_jp', label: '日剧', doubanSlug: 'tv_japanese', region: '日本', country: 'JP', itemMinDate: tvArchiveMinDate }),
        movieCn,
        varietyCn,
        createTvSpec({ id: 'tv_us', label: '美剧', doubanSlug: 'tv_american', region: '美国', country: 'US', itemMinDate: tvArchiveMinDate })
    ];
}

// StreamScout — data module: owns the clip-list request, paging, the
// prefetch cache and the response shape. `page()` throws on failure;
// `prefetch()` swallows so a failed background fetch never surfaces to the
// user (it just falls back to a live fetch on demand).

const ClipFeed = (() => {
    const API_BASE = '/v1.0';

    let prefetchedThreshold = null;
    let prefetchedPage = null;

    // `cursor` marks the last clip already shown; null asks for the newest page.
    function buildUrl(threshold, cursor) {
        const url = `${API_BASE}/clip?min_intensity=${threshold}`;
        return cursor ? `${url}&before=${cursor}` : url;
    }

    function toPage(data) {
        return {
            clips: data.clips || [],
            totalCount: data.total_count || 0,
            hasMore: data.has_more || false,
            nextCursor: data.next_cursor || null
        };
    }

    function preloadThumbnails(clips) {
        clips.forEach(clip => {
            if (clip.thumbnail_url) {
                const img = new Image();
                img.src = clip.thumbnail_url;
            }
        });
    }

    async function page(threshold, cursor) {
        const response = await fetch(buildUrl(threshold, cursor));
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        return toPage(await response.json());
    }

    function prefetch(threshold, cursor) {
        prefetchedThreshold = null;
        prefetchedPage = null;

        page(threshold, cursor)
            .then(result => {
                prefetchedThreshold = threshold;
                prefetchedPage = result;
                preloadThumbnails(result.clips);
            })
            .catch(err => {
                console.warn('Prefetch failed (will fetch on demand):', err);
                prefetchedThreshold = null;
                prefetchedPage = null;
            });
    }

    function takePrefetched(threshold) {
        if (prefetchedPage === null || prefetchedThreshold !== threshold) {
            return null;
        }
        const result = prefetchedPage;
        prefetchedThreshold = null;
        prefetchedPage = null;
        return result;
    }

    function reset() {
        prefetchedThreshold = null;
        prefetchedPage = null;
    }

    return { page, prefetch, takePrefetched, reset };
})();

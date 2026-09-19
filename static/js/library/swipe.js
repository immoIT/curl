// Swipe actions for root library folders.
//
// Important: a horizontal swipe must not generate the click that opens/closes
// a folder. Folder opening itself is handled by the delegated .folder-toggle
// listener in folder.js.

function attachSwipeListeners() {
    document.querySelectorAll('.root-folder-swipe').forEach(container => {
        if (container.dataset.swipeBound === '1') return;

        const content = container.querySelector('.swipe-content');
        if (!content) return;

        let startX = 0;
        let currentX = 0;
        let isDragging = false;
        let didSwipe = false;

        const maxSwipe = 80;
        const swipeThreshold = 60;

        const resetSwipe = () => {
            content.style.transition = 'transform .25s ease';
            content.style.transform = 'translateX(0)';
            container.classList.remove('is-swiping', 'is-swiping-right');
            container.dataset.suppressClick = '0';
        };

        content.addEventListener('touchstart', (e) => {
            // When a folder is open, normal taps should always remain normal
            // taps. Do not start the swipe gesture in that state.
            const folderId = container.dataset.id;
            const children = document.getElementById(`children-${folderId}`);
            if (children && !children.classList.contains('d-none')) {
                isDragging = false;
                return;
            }

            startX = e.touches[0].clientX;
            currentX = 0;
            isDragging = true;
            didSwipe = false;
            container.dataset.suppressClick = '0';
            content.style.transition = 'none';
        }, { passive: true });

        content.addEventListener('touchmove', (e) => {
            if (!isDragging) return;

            currentX = e.touches[0].clientX - startX;

            // Ignore tiny movement so a regular tap remains a click.
            if (Math.abs(currentX) < 8) return;

            if (Math.abs(currentX) >= 12) {
                didSwipe = true;
            }

            const translate = Math.max(-maxSwipe, Math.min(currentX, maxSwipe));
            content.style.transform = `translateX(${translate}px)`;

            if (translate < -10) {
                container.classList.add('is-swiping');
                container.classList.remove('is-swiping-right');
            } else if (translate > 10) {
                container.classList.add('is-swiping-right');
                container.classList.remove('is-swiping');
            } else {
                container.classList.remove('is-swiping', 'is-swiping-right');
            }
        }, { passive: true });

        content.addEventListener('touchend', () => {
            if (!isDragging) return;

            isDragging = false;
            content.style.transition = 'transform .25s ease';

            if (currentX <= -swipeThreshold) {
                content.style.transform = `translateX(-${maxSwipe}px)`;
                container.classList.add('is-swiping');
                container.classList.remove('is-swiping-right');
                container.dataset.suppressClick = '1';
            } else if (currentX >= swipeThreshold) {
                content.style.transform = `translateX(${maxSwipe}px)`;
                container.classList.add('is-swiping-right');
                container.classList.remove('is-swiping');
                container.dataset.suppressClick = '1';
            } else {
                resetSwipe();
                if (didSwipe) {
                    // Prevent the synthetic click generated after a short drag.
                    container.dataset.suppressClick = '1';
                    setTimeout(() => {
                        if (container.dataset.suppressClick === '1') {
                            container.dataset.suppressClick = '0';
                        }
                    }, 350);
                }
            }
        }, { passive: true });

        // Stop the browser's synthetic click after a real swipe. Do this in
        // capture phase so it wins over button handlers.
        container.addEventListener('click', (event) => {
            if (container.dataset.suppressClick !== '1') return;

            event.preventDefault();
            event.stopPropagation();
            container.dataset.suppressClick = '0';
        }, true);

        container.dataset.swipeBound = '1';
    });
}

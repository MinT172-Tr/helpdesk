// Đánh dấu mục đang đọc trong mục lục
(() => {
  const links = [...document.querySelectorAll('nav.toc a')];
  if (!('IntersectionObserver' in window) || !links.length) return;
  const byId = new Map(links.map(a => [a.getAttribute('href').slice(1), a]));
  const io = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) {
      links.forEach(a => a.classList.remove('on'));
      byId.get(e.target.id)?.classList.add('on');
    }
  }, { rootMargin: '-20% 0px -70% 0px' });
  document.querySelectorAll('main section[id]').forEach(s => io.observe(s));
})();
// In / xuất PDF: mở hết phần hỏi đáp
addEventListener('beforeprint', () => document.querySelectorAll('details').forEach(d => d.open = true));

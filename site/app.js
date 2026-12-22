// vxpg docs & landing page interactions
(() => {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // 1. Mobile navigation drawer
  const menuBtn = document.getElementById("menu-toggle");
  const mobilePanel = document.getElementById("mobile-panel");
  if (menuBtn && mobilePanel) {
    const toggle = (force) => {
      const open = typeof force === "boolean" ? force : !mobilePanel.classList.contains("open");
      mobilePanel.classList.toggle("open", open);
      menuBtn.setAttribute("aria-expanded", String(open));
      mobilePanel.setAttribute("aria-hidden", String(!open));
      document.body.style.overflow = open ? "hidden" : "";
    };
    menuBtn.addEventListener("click", () => toggle());
    mobilePanel.querySelectorAll("a").forEach((a) => a.addEventListener("click", () => toggle(false)));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && mobilePanel.classList.contains("open")) toggle(false);
    });
  }

  // 2. Scroll reveal sections (IntersectionObserver, run once)
  const reveals = document.querySelectorAll(".reveal");
  if (reveals.length > 0) {
    if (reduced || !("IntersectionObserver" in window)) {
      reveals.forEach((el) => el.classList.add("visible"));
    } else {
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              entry.target.classList.add("visible");
              io.unobserve(entry.target);
            }
          });
        },
        { threshold: 0.12 },
      );
      reveals.forEach((el) => io.observe(el));
    }
  }

  // 3. Tagline word-by-word reveal (B11: rAF-throttled scroll trigger)
  const taglineEl = document.getElementById("tagline-reveal");
  if (taglineEl) {
    const words = Array.from(taglineEl.querySelectorAll(".tagline-word"));
    if (reduced) {
      words.forEach((w) => w.classList.add("active"));
    } else {
      let ticking = false;
      const updateWords = () => {
        ticking = false;
        const rect = taglineEl.getBoundingClientRect();
        const vh = window.innerHeight;
        // Progress goes 0 -> 1 as tagline travels from 88% viewport height to 28% viewport height
        const raw = (vh * 0.88 - rect.top) / (vh * 0.6);
        const progress = Math.max(0, Math.min(1, raw));
        const activeCount = Math.round(progress * words.length);
        words.forEach((w, idx) => w.classList.toggle("active", idx < activeCount));
      };
      const onScroll = () => {
        if (!ticking) {
          ticking = true;
          requestAnimationFrame(updateWords);
        }
      };
      window.addEventListener("scroll", onScroll, { passive: true });
      window.addEventListener("resize", onScroll, { passive: true });
      updateWords();
    }
  }

  // 4. Copy buttons on code blocks
  document.querySelectorAll("[data-copy-target]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-copy-target");
      const target = id ? document.getElementById(id) : null;
      if (!target) return;
      try {
        await navigator.clipboard.writeText(target.textContent || "");
        const prev = btn.textContent;
        btn.textContent = "Copied";
        btn.classList.add("copied");
        setTimeout(() => {
          btn.textContent = prev || "Copy";
          btn.classList.remove("copied");
        }, 1600);
      } catch {
        btn.textContent = "Select text";
      }
    });
  });

  // 5. Hero showcase interactive tabs, DAG focus sync & copy button
  const tabs = document.querySelectorAll("[data-showcase-tab]");
  const panels = document.querySelectorAll("[data-showcase-panel]");
  const dagNodes = document.querySelectorAll("[data-dag-node]");
  const dagFocusMap = {
    fork: ["seed", "main", "dev"],
    wake: ["main", "staging"],
    whois: ["main", "dev"],
  };
  const syncDag = (key) => {
    if (!dagNodes.length) return;
    const active = dagFocusMap[key] || ["seed", "main", "dev", "staging"];
    dagNodes.forEach((node) => {
      const id = node.getAttribute("data-dag-node");
      node.classList.toggle("is-dim", !active.includes(id));
    });
  };
  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const key = tab.getAttribute("data-showcase-tab");
      tabs.forEach((t) => t.setAttribute("aria-selected", String(t === tab)));
      panels.forEach((p) => {
        p.classList.toggle("hidden", p.getAttribute("data-showcase-panel") !== key);
      });
      syncDag(key);
    });
  });
  if (tabs.length > 0) {
    const initial = tabs[0].getAttribute("data-showcase-tab");
    syncDag(initial);
  }
  const showcaseCopyBtn = document.getElementById("showcase-copy-btn");
  if (showcaseCopyBtn) {
    showcaseCopyBtn.addEventListener("click", async () => {
      const activePanel = document.querySelector("[data-showcase-panel]:not(.hidden)");
      if (!activePanel) return;
      try {
        await navigator.clipboard.writeText(activePanel.textContent || "");
        const prev = showcaseCopyBtn.textContent;
        showcaseCopyBtn.textContent = "Copied";
        showcaseCopyBtn.classList.add("copied");
        setTimeout(() => {
          showcaseCopyBtn.textContent = prev || "Copy";
          showcaseCopyBtn.classList.remove("copied");
        }, 1600);
      } catch {
        showcaseCopyBtn.textContent = "Select text";
      }
    });
  }

  // 6. Tutorial step completion tracker (localStorage)
  const stepBtns = document.querySelectorAll("[data-step-key]");
  const progressBar = document.getElementById("tutorial-progress");
  const progressLabel = document.getElementById("tutorial-progress-label");
  if (stepBtns.length > 0) {
    const STORAGE_KEY = "vxpg_tutorial_done_v1";
    let done = {};
    try {
      done = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    } catch {
      done = {};
    }
    const render = () => {
      let count = 0;
      stepBtns.forEach((btn) => {
        const key = btn.getAttribute("data-step-key");
        const isDone = Boolean(done[key]);
        if (isDone) count++;
        btn.setAttribute("aria-pressed", String(isDone));
        btn.textContent = isDone ? "Completed" : "Mark complete";
        const navTick = document.querySelector(`[data-nav-tick="${key}"]`);
        if (navTick) navTick.textContent = isDone ? "Done" : "";
      });
      const pct = stepBtns.length ? count / stepBtns.length : 0;
      if (progressBar) progressBar.style.transform = `scaleX(${pct})`;
      if (progressLabel) progressLabel.textContent = `${count} of ${stepBtns.length} steps completed`;
    };
    stepBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-step-key");
        done[key] = !done[key];
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(done));
        } catch {
          // ignore storage quota
        }
        render();
      });
    });
    render();
  }

  // 7. Docs client side search & empty state
  const docsSearch = document.getElementById("docs-search");
  const docSections = document.querySelectorAll("[data-doc-section]");
  const docsEmpty = document.getElementById("docs-empty");
  if (docsSearch && docSections.length > 0) {
    docsSearch.addEventListener("input", () => {
      const q = docsSearch.value.trim().toLowerCase();
      let shown = 0;
      docSections.forEach((sec) => {
        const match = !q || (sec.textContent || "").toLowerCase().includes(q);
        sec.classList.toggle("hidden", !match);
        if (match) shown++;
      });
      if (docsEmpty) docsEmpty.classList.toggle("hidden", shown > 0);
    });
  }

  // 8. Active sidebar highlight on scroll (docs & tutorial)
  const sideLinks = document.querySelectorAll('.sidebar a[href^="#"]');
  if (sideLinks.length > 0 && "IntersectionObserver" in window) {
    const map = new Map();
    sideLinks.forEach((a) => {
      const id = a.getAttribute("href").slice(1);
      map.set(id, a);
    });
    const spy = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            sideLinks.forEach((l) => l.classList.remove("active"));
            const link = map.get(entry.target.id);
            if (link) link.classList.add("active");
          }
        });
      },
      { rootMargin: "-25% 0px -60% 0px" },
    );
    map.forEach((_, id) => {
      const target = document.getElementById(id);
      if (target) spy.observe(target);
    });
  }
})();

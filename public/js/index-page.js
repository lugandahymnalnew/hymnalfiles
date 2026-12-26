(function () {
    const collections = [
        { label: "Children's songs", urls: ["/data/children-songs.json"], normalise: normaliseChildrenSongs },
        { label: "Main hymns", urls: ["/lugSongs", "/api/songs/all"], normalise: normaliseMainSongs }
    ];

    function escapeHtml(value) {
        return String(value ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function renderEntries(entries) {
        const container = document.getElementById("ind");
        if (!container) {
            return;
        }

        if (!entries.length) {
            container.innerHTML = `
                <div class="tittle">
                    <div class="song" style="width:100%;">
                        <b>No songs found</b><br>Try another search term
                    </div>
                </div>
            `;
            return;
        }

        container.innerHTML = entries.map((entry) => {
            const badge = entry.collection === "children" ? "Abaana" : (entry.an || "");
            const composer = entry.collection === "children"
                ? "Children Songs"
                : (entry.composer || "Unknown");
            const secondaryTitle = entry.EngTit || "";
            const signUp = entry.signUp || "";
            const signDown = entry.signDown || "";

            return `
                <a href="${escapeHtml(entry.href)}">
                    <div class="tittle">
                        <div class="No">
                            <b>${escapeHtml(entry.number)}</b><br>${escapeHtml(entry.EngNo || "")}
                        </div>
                        <div class="song">
                            <b>${escapeHtml(entry.song)}</b><br>${escapeHtml(secondaryTitle)}
                        </div>
                        <div class="an">${escapeHtml(badge)}</div>
                        <div class="sign">
                            ${escapeHtml(signUp)}<br>${escapeHtml(signDown)}
                        </div>
                        <div class="comp">
                            ${escapeHtml(composer)}<br><b>${escapeHtml(entry.doh || entry.collectionLabel || "")}</b>
                        </div>
                    </div>
                </a>
            `;
        }).join("");
    }

    function normaliseMainSongs(items) {
        return items.map((song) => ({
            collection: "main",
            collectionLabel: "Main Hymnal",
            href: `/songs.html?song=${encodeURIComponent(song.number)}`,
            number: song.number,
            EngNo: song.EngNo || "",
            song: song.song || "",
            EngTit: song.EngTit || "",
            an: song.An || "",
            signUp: song.signUp || "",
            signDown: song.signDown || "",
            composer: song.composer || "",
            doh: song.doh || ""
        }));
    }

    function normaliseChildrenSongs(items) {
        return items.map((song) => ({
            collection: "children",
            collectionLabel: "Children Songs",
            href: song.href,
            number: song.number,
            EngNo: "",
            song: song.song,
            EngTit: song.EngTit || "",
            an: "",
            signUp: "",
            signDown: "",
            composer: "",
            doh: song.doh || ""
        }));
    }

    function applySearch() {
        const allEntries = collections.flatMap(collection => collection.entries || []);
        if (!allEntries.length) {
            document.getElementById("ind").textContent = "";
            return;
        }
        const input = document.getElementById("ser");
        const filter = (input?.value || "").trim().toUpperCase();

        if (!filter) {
            renderEntries(allEntries);
            return;
        }

        const filtered = allEntries.filter((entry) => {
            const haystack = [
                entry.number,
                entry.song,
                entry.EngTit,
                entry.EngNo,
                entry.composer,
                entry.doh,
                entry.collectionLabel
            ].join(" ").toUpperCase();

            return haystack.includes(filter);
        });

        renderEntries(filtered);
    }

    window.serFunction = applySearch;

    async function loadCollection(collection) {
        for (const url of collection.urls) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            try {
                const response = await fetch(url, { signal: controller.signal });
                if (!response.ok) throw new Error("HTTP " + response.status);
                const body = await response.json();
                const songs = Array.isArray(body) ? body : body?.data;
                if (!Array.isArray(songs) || !songs.length) throw new Error("Missing song list");
                collection.entries = collection.normalise(songs);
                return;
            } catch (error) {
                console.warn("Could not load " + url, error);
            } finally {
                clearTimeout(timer);
            }
        }
    }

    function loadIndex() {
        const container = document.getElementById("ind");
        if (!container) return;
        for (const collection of collections) {
            const status = document.createElement("div");
            status.setAttribute("role", "status");
            container.before(status);

            async function refresh() {
                status.textContent = "Loading " + collection.label.toLowerCase() + "...";
                await loadCollection(collection);
                if (collection.entries) {
                    status.remove();
                } else {
                    status.textContent = collection.label + " could not be loaded. ";
                    const retry = document.createElement("button");
                    retry.textContent = "Try again";
                    retry.addEventListener("click", refresh);
                    status.append(retry);
                }
                applySearch();
            }

            refresh();
        }
        applySearch();
    }

    document.addEventListener("DOMContentLoaded", loadIndex);
})();

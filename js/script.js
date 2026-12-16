(() => {
  'use strict';
  if (!window.jQuery || !window.maplibregl || !window.deck || !window.Papa) {
    const status = document.querySelector('#load-status');
    status.hidden = false;
    status.textContent = 'プログラムを読み込めませんでした。通信状態を確認してください。';
    document.querySelector('#start-button').textContent = '読み込みに失敗しました';
    const button = document.querySelector('#retry-button');
    button.hidden = false;
    button.onclick = () => location.reload();
    return;
  }
  const $ = window.jQuery;
  const CONFIG = {
    latestYear: 2026,
    comparisonYears: [2025, 2016, 2007],
    dataDirectory: 'data/',
    view: {
      center: [139.2, 35.8],
      zoom: 8,
      pitch: 40,
      bearing: -10
    },
    mapStyle: 'https://tiles.openfreemap.org/styles/dark',
    radius: 2000,
    metresPerYen: 0.01,
    metresPerPercent: 100,
    breaks: [20000, 30000, 40000, 60000, 70000, 100000, 140000, 200000, 330000],
    priceColors: ['313695', '4575b4', '74add1', 'abd9e9', 'e0f3f8', 'fee090', 'fdae61', 'f46d43', 'd73027', 'a50026'],
    rateBreaks: [5, 10, 20, 30],
    negativeColors: ['c6dbef', '9ecae1', '6baed6', '3182bd', '08519c'],
    positiveColors: ['fcbba1', 'fc9272', 'fb6a4a', 'de2d26', 'a50f15'],
    neutralColor: 'a4a4a4'
  };
  const LANDTYPES = {
    '000': '住宅地',
    '003': '宅地見込地',
    '005': '商業地',
    '007': '準工業地',
    '009': '工業地',
    '010': '市街化調整区域内の現況宅地',
    '013': '林地'
  };
  const format = value => Number(value).toLocaleString('ja-JP', { maximumFractionDigits: 0 });
  const formatRate = value => `${value > 0 ? '+' : ''}${value.toFixed(1)}`;
  const rgb = hex => [0, 2, 4].map(index => parseInt(hex.slice(index, index + 2), 16));

  const band = (value, breaks) => {
    const index = breaks.findIndex(limit => value < limit);
    return index === -1 ? breaks.length : index;
  };
  const meanPrice = list => list.reduce((sum, point) => sum + point.price, 0) / list.length;
  const comparison = () => activeYear !== CONFIG.latestYear;
  const cache = new Map();
  let map, overlay, cells = [], activeYear = CONFIG.latestYear, requestNumber = 0, csvRequest;
  let ready = false, failed = false, mapReady = false, barsReady = false, styleReady = false;
  let loadingTimer, toastTimer, menuOpener;
  const EARTH_RADIUS = 6378137;
  const RAD = Math.PI / 180;
  const SQRT3 = Math.sqrt(3);
  const project = ([lon, lat]) => [EARTH_RADIUS * lon * RAD, EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + lat * RAD / 2))];
  const unproject = ([x, y]) => [x / EARTH_RADIUS / RAD, (2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2) / RAD];
  const origin = project(CONFIG.view.center);
  let meshRadius = CONFIG.radius / Math.cos(CONFIG.view.center[1] * RAD);

  const meshIndex = position => {
    const [px, py] = project(position);
    const x = px - origin[0], y = py - origin[1];
    const q = (SQRT3 / 3 * x - y / 3) / meshRadius;
    const r = (2 / 3 * y) / meshRadius;
    const s = -q - r;
    let qi = Math.round(q), ri = Math.round(r), si = Math.round(s);
    const dq = Math.abs(qi - q), dr = Math.abs(ri - r), ds = Math.abs(si - s);
    if (dq > dr && dq > ds) {
      qi = -ri - si;
    } else if (dr > ds) {
      ri = -qi - si;
    }
    return `${qi},${ri}`;
  };

  const meshPolygon = key => {
    const [q, r] = key.split(',').map(Number);
    const x = origin[0] + meshRadius * SQRT3 * (q + r / 2);
    const y = origin[1] + meshRadius * 1.5 * r;
    return Array.from({ length: 6 }, (_, i) => {
      const angle = (30 + 60 * i) * RAD;
      return unproject([x + meshRadius * Math.cos(angle), y + meshRadius * Math.sin(angle)]);
    });
  };

  const groupPoints = (points, landtype) => {
    const groups = new Map();
    points.forEach(point => {
      if (landtype !== 'all' && point.landtype !== landtype) {
        return;
      }
      const key = meshIndex(point.position);
      if (!groups.has(key)) {
        groups.set(key, []);
      }
      groups.get(key).push(point);
    });
    return groups;
  };

  const buildCells = () => {
    const landtype = $('#landtype').val();
    const latest = groupPoints(cache.get(CONFIG.latestYear) || [], landtype);
    const past = comparison() ? groupPoints(cache.get(activeYear) || [], landtype) : null;
    cells = [];
    latest.forEach((points, key) => {
      const pastPoints = past?.get(key);
      if (past && !pastPoints?.length) {
        return;
      }
      const price = meanPrice(points);
      const pastPrice = pastPoints ? meanPrice(pastPoints) : null;
      const rate = pastPrice === null ? null : (price / pastPrice - 1) * 100;
      cells.push({
        polygon: meshPolygon(key),
        points,
        pastPoints,
        price,
        pastPrice,
        rate
      });
    });
    renderBars();
  };

  const toast = message => {
    clearTimeout(toastTimer);
    $('#toast').text(message).prop('hidden', false);
    toastTimer = setTimeout(() => $('#toast').prop('hidden', true), 3500);
  };

  const showError = message => {
    if (ready) {
      return toast(message);
    }
    failed = true;
    clearTimeout(loadingTimer);
    $('#load-status').addClass('error-message').text(message).prop('hidden', false);
    $('#start-button').prop('disabled', true).text('読み込みに失敗しました');
    $('#retry-button').prop('hidden', false);
  };

  const checkReady = () => {
    if (ready || failed || !mapReady || !barsReady) {
      return;
    }
    ready = true;
    clearTimeout(loadingTimer);
    $('#load-status').empty().prop('hidden', true);
    $('#start-button').prop('disabled', false).text('地図を見る');
    $('#retry-button').prop('hidden', true);
  };

  const parseCSV = csv => {
    const parsed = Papa.parse(csv, { header: true, skipEmptyLines: 'greedy' });
    const required = ['longitude', 'latitude', 'landtype', 'price', 'station', 'distance'];
    if (parsed.errors.length || !required.every(key => parsed.meta.fields?.includes(key))) {
      throw new Error('CSVの見出しや形式が正しくありません。');
    }
    const result = [];
    parsed.data.forEach((row, index) => {
      const longitude = Number(row.longitude), latitude = Number(row.latitude), price = Number(row.price);
      if (!row.longitude.trim() || !row.latitude.trim() || !Number.isFinite(longitude) || !Number.isFinite(latitude) ||
        Math.abs(longitude) > 180 || Math.abs(latitude) > 85 || !Number.isFinite(price) || price < 0) {
        throw new Error(`CSVの${index + 2}行目の座標または価格が不正です。`);
      }
      if (price === 0) {
        return;
      }
      const position = [longitude, latitude];
      const distance = row.distance.trim() === '' ? null : Number(row.distance);
      result.push({
        position,
        price,
        landtype: row.landtype.trim().padStart(3, '0'),
        station: row.station.trim(),
        distance: Number.isFinite(distance) && distance >= 0 ? distance : null
      });
    });
    if (!result.length) {
      throw new Error('CSVに表示できる地点がありません。');
    }
    return result;
  };

  const loadYear = async (year) => {
    if (![CONFIG.latestYear, ...CONFIG.comparisonYears].includes(year)) {
      return;
    }
    const number = ++requestNumber;
    csvRequest?.abort();
    $('#year-select').attr('aria-busy', 'true');
    $('#year-status').removeClass('error-message').prop('hidden', false).text(`${year}年のデータを読み込み中…`);
    try {
      if (!cache.has(year)) {
        csvRequest = $.ajax({
          url: `${CONFIG.dataDirectory}data-${year}.csv`,
          dataType: 'text',
          timeout: 30000
        });
        const csv = await csvRequest;
        if (number !== requestNumber) {
          return;
        }
        cache.set(year, parseCSV(csv));
      }
      if (number !== requestNumber) {
        return;
      }
      activeYear = year;
      if ($('#detail-panel').hasClass('is-open')) {
        closeDrawers();
      }
      $('#year-select').val(String(year));
      $('#year-status').empty().prop('hidden', true);
      updateLegend();
      buildCells();
    } catch (error) {
      if (number !== requestNumber || error?.statusText === 'abort') {
        return;
      }
      $('#year-select').val(String(activeYear));
      const message = error instanceof Error ? error.message : `${year}年のCSVを読み込めませんでした。`;
      $('#year-status').addClass('error-message').prop('hidden', false).text(message);
      if (!ready) {
        showError(message);
      }
    } finally {
      if (number === requestNumber) {
        csvRequest = null;
        $('#year-select').attr('aria-busy', 'false');
      }
    }
  };

  const cellColor = cell => {
    if (cell.rate === null) {
      return rgb(CONFIG.priceColors[band(cell.price, CONFIG.breaks)]);
    }
    if (cell.rate === 0) {
      return rgb(CONFIG.neutralColor);
    }
    const colors = cell.rate < 0 ? CONFIG.negativeColors : CONFIG.positiveColors;
    return rgb(colors[band(Math.abs(cell.rate), CONFIG.rateBreaks)]);
  };

  const updateLegend = () => {
    const legend = $('#color-legend').empty();
    const add = (color, label) => $('<li>').append($('<i>').css('background-color', `#${color}`), $('<span>').text(label)).appendTo(legend);
    $('#legend-title').text(comparison() ? '地価の騰落率' : '1m²あたりの価格');
    if (!comparison()) {
      CONFIG.priceColors.forEach((color, index) => {
        const low = index ? CONFIG.breaks[index - 1] : null, high = CONFIG.breaks[index];
        const label = low === null ? `${format(high)}円未満` : high ? `${format(low)}〜${format(high)}円未満` : `${format(low)}円以上`;
        add(color, label);
      });
      return;
    }
    const rateLabel = (sign, index) => {
      const low = index ? CONFIG.rateBreaks[index - 1] : 0, high = CONFIG.rateBreaks[index];
      return high ? (low ? `${sign}${low}%以上〜${high}%未満` : `${sign}5%未満`) : `${sign}${low}%以上`;
    };
    for (let i = CONFIG.negativeColors.length - 1; i >= 0; i--) {
      add(CONFIG.negativeColors[i], rateLabel('下落 ', i));
    }
    add(CONFIG.neutralColor, '変動なし（0%）');
    CONFIG.positiveColors.forEach((color, index) => add(color, rateLabel('上昇 ', index)));
  };

  const renderBars = () => {
    if (!overlay) {
      return;
    }
    overlay.setProps({
      layers: [new deck.PolygonLayer({
          id: 'land-prices',
          data: cells,
          getPolygon: cell => cell.polygon,
          extruded: true,
          filled: true,
          stroked: false,
          wireframe: false,
          getFillColor: cellColor,
          getElevation: cell => cell.rate === null ? cell.price * CONFIG.metresPerYen : Math.abs(cell.rate) * CONFIG.metresPerPercent,
          elevationScale: Number($('#height-scale').val()),
          material: {
            ambient: 0.55,
            diffuse: 0.6,
            shininess: 24,
            specularColor: [40, 40, 40]
          },
          pickable: true,
          autoHighlight: true,
          highlightColor: [240, 220, 0, 210],
          onClick: ({ object }) => {
            if (object?.points?.length) {
              showCell(object);
            }
          }
        })]
    });
  };
  const stationOrder = new Intl.Collator('ja', { numeric: true });

  const pointOrder = (a, b) => {
    if (Boolean(a.station) !== Boolean(b.station)) {
      return a.station ? -1 : 1;
    }
    return stationOrder.compare(a.station, b.station) || (a.distance ?? Infinity) - (b.distance ?? Infinity);
  };

  const fillTable = (selector, points) => {
    const tbody = $(selector).empty();
    const fragment = document.createDocumentFragment();
    [...points].sort(pointOrder).forEach(point => {
      const row = $('<tr>');
      $('<td>').text(point.station || '—').appendTo(row);
      const distance = $('<td>').text(point.distance === null ? '—' : format(point.distance));
      if (point.distance !== null) {
        distance.append($('<small>').text('m'));
      }
      distance.appendTo(row);
      $('<td>').text(LANDTYPES[point.landtype] || point.landtype).appendTo(row);
      $('<td>').text(format(point.price)).append($('<small>').text('円/㎡')).appendTo(row);
      fragment.appendChild(row[0]);
    });
    tbody.append(fragment);
  };

  const showCell = cell => {
    const isComparison = cell.rate !== null;
    const prices = cell.points.map(point => point.price);
    $('#cell-price-label').text(isComparison ? '平均地価（最新）' : '平均地価');
    $('#cell-count-label').text(isComparison ? '地点数（最新）' : '地点数');
    $('#cell-price').text(format(cell.price));
    $('#cell-count').text(format(cell.points.length));
    $('#cell-high').text(format(Math.max(...prices)));
    $('#cell-low').text(format(Math.min(...prices)));
    $('.comparison-only').prop('hidden', !isComparison);
    if (isComparison) {
      $('#past-price-label').text(`平均地価（${activeYear}年）`);
      $('#past-count-label').text(`地点数（${activeYear}年）`);
      $('#past-price').text(format(cell.pastPrice));
      $('#past-count').text(format(cell.pastPoints.length));
      $('#cell-rate').text(formatRate(cell.rate)).toggleClass('positive', cell.rate > 0).toggleClass('negative', cell.rate < 0);
      $('#past-table-caption').text(`${activeYear}年の地点`);
      fillTable('#past-point-rows', cell.pastPoints);
    } else {
      $('#past-point-rows').empty();
    }
    fillTable('#point-rows', cell.points);
    openDrawer('#detail-panel');
  };

  const closeDrawers = (restoreFocus = true) => {
    if ($('.drawer').toArray().some(panel => panel.contains(document.activeElement))) {
      map?.getCanvas().focus();
    }
    $('.drawer').removeClass('is-open').prop('inert', true).attr('aria-hidden', 'true');
    $('#drawer-backdrop').prop('hidden', true);
    $('#settings-button').attr('aria-expanded', 'false');
    if (restoreFocus && menuOpener?.isConnected) {
      menuOpener.focus({ preventScroll: true });
    }
  };

  const openDrawer = selector => {
    const opener = document.activeElement;
    closeDrawers(false);
    menuOpener = opener;
    $(selector).prop('inert', false).attr('aria-hidden', 'false').addClass('is-open').scrollTop(0);
    $('#drawer-backdrop').prop('hidden', false);
    $('#settings-button').attr('aria-expanded', String(selector === '#settings-panel'));
    $(selector).find('.close-button').trigger('focus');
  };

  const setCover = show => {
    if (show) {
      closeDrawers(false);
      $('#cover').prop('inert', false).attr('aria-hidden', 'false').removeClass('is-hidden');
      $('#start-button').trigger('focus');
      $('#map-shell').prop('inert', true);
    } else {
      if (!ready) {
        return;
      }
      $('#map-shell').prop('inert', false);
      map.getCanvas().focus();
      $('#cover').prop('inert', true).attr('aria-hidden', 'true').addClass('is-hidden');
    }
    $('body').toggleClass('has-cover', show);
  };

  const updateShareLinks = () => {
    const text = '全国「公示地価」3Dマップ\nhttps://kaz-ogiwara.github.io/land-price-3d-map/';
    $('#share-x').attr('href', `https://x.com/intent/tweet?text=${encodeURIComponent(text)}`);
    $('#share-line').attr('href', `https://line.me/R/share?text=${encodeURIComponent(text)}`);
    $('#share-bluesky').attr('href', `https://bsky.app/intent/compose?text=${encodeURIComponent(text)}`);
  };

  const bindUI = () => {
    updateLegend();
    $('#start-button').on('click', () => setCover(false));
    $('#cover').on('click', event => {
      if (!$(event.target).closest('.cover-inner').length) {
        setCover(false);
      }
    });
    $('#intro-button').on('click', () => setCover(true));
    $('#retry-button').on('click', () => location.reload());
    $('#settings-button').on('click', () => openDrawer('#settings-panel'));
    $('#close-settings, #close-detail, #drawer-backdrop').on('click', () => closeDrawers());
    $('#year-select').on('change', event => loadYear(Number(event.currentTarget.value)));
    $('#landtype').on('change', buildCells);
    $('#height-scale').on('input', event => {
      $('#height-value').text(`×${Number(event.currentTarget.value).toFixed(1)}`);
      renderBars();
    });
    $('#radius-scale').on('input', event => {
      const radius = Number(event.currentTarget.value);
      $('#radius-value').text(`${format(radius)}m`);
      meshRadius = radius / Math.cos(CONFIG.view.center[1] * RAD);
      buildCells();
    });
    $(document).on('keydown', event => {
      const covered = $('body').hasClass('has-cover');
      if (event.key === 'Escape') {
        if (covered) {
          setCover(false);
        } else {
          closeDrawers();
        }
      }
      if (event.key !== 'Tab') {
        return;
      }
      const surface = covered ? $('#cover') : $('.drawer.is-open');
      const items = surface.find('a[href], button:not(:disabled), select, input').filter(':visible').toArray();
      if (!items.length) {
        return;
      }
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      }
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    updateShareLinks();
    $('.share-buttons a').on('pointerdown focus click', updateShareLinks);
    $('#share-copy').on('click', async () => {
      try {
        await navigator.clipboard.writeText(location.href);
        toast('リンクをコピーしました。');
      } catch {
        toast('アドレスバーのURLをコピーしてください。');
      }
    });
  };

  const localizeLabels = () => {
    map.getStyle().layers.forEach(layer => {
      const field = layer.layout?.['text-field'];
      if (layer.type !== 'symbol' || !field || !/["{]name(?=[:_"}])/.test(JSON.stringify(field))) {
        return;
      }
      map.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:ja'], ['get', 'name'], ['get', 'name:nonlatin'], ['get', 'name_en'], ['get', 'name:latin'], '']);
    });
  };
  $(async () => {
    bindUI();
    if (location.protocol === 'file:') {
      return showError('同梱READMEの手順でWebサーバーから開いてください。');
    }
    loadingTimer = setTimeout(() => {
      $('#load-status').text('読み込みに時間がかかっています。').prop('hidden', false);
      $('#retry-button').prop('hidden', false);
    }, 45000);
    try {
      map = new maplibregl.Map({
        container: 'map',
        style: CONFIG.mapStyle,
        ...CONFIG.view,
        minZoom: 5,
        maxZoom: 11,
        maxPitch: 60,
        maxBounds: [[121, 20], [154, 47]],
        renderWorldCopies: false,
        attributionControl: false,
        localIdeographFontFamily: 'sans-serif'
      });
      map.on('style.load', () => {
        localizeLabels();
        styleReady = true;
      });
      map.addControl(new maplibregl.NavigationControl({
        showZoom: false,
        showCompass: true,
        visualizePitch: true
      }), 'top-right');
      map.addControl(new maplibregl.AttributionControl({
        compact: false, customAttribution: '<a href="https://openfreemap.org/" target="_blank" rel="noopener noreferrer">OpenFreeMap</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>'
      }), 'bottom-right');
      map.on('error', event => {
        console.warn('背景地図:', event.error?.message);
        if (!ready && !styleReady && !event.sourceId && !event.tile) {
          showError('背景地図を読み込めませんでした。再読み込みしてください。');
        }
      });
      map.once('idle', () => {
        mapReady = true;
        checkReady();
      });
      overlay = new deck.MapboxOverlay({
        interleaved: false,
        layers: [],
        useDevicePixels: Math.min(devicePixelRatio, 2),
        pickingRadius: 5,
        onAfterRender: () => {
          if (cache.has(CONFIG.latestYear)) {
            barsReady = true;
            checkReady();
          }
        },
        onError: error => {
          console.error(error);
          showError('3D表示を開始できませんでした。WebGL対応ブラウザーで再読み込みしてください。');
        }
      });
      map.addControl(overlay);
      await loadYear(CONFIG.latestYear);
    } catch (error) {
      console.error(error);
      showError('地図を開始できませんでした。WebGL対応ブラウザーで再読み込みしてください。');
    }
  });
})();

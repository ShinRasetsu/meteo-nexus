        // --- REGEXP INSTANCES ---
        const RX_NUM = "([+-]?\\d+(?:\\.\\d+)?)";
        const RX_DEST = new RegExp(`destination=${RX_NUM},${RX_NUM}`, 'i');
        const RX_MARKERS = /markers=([^"&>]+)/i;
        const RX_PB_EXACT = new RegExp(`!([13])d${RX_NUM}!([24])d${RX_NUM}`, 'g');
        const FALLBACK_REGEXES = [
            new RegExp(`(?:search|loc)\\/${RX_NUM},${RX_NUM}`, 'i'),
            new RegExp(`(?:query|q)=loc:${RX_NUM},${RX_NUM}`, 'i'),
            new RegExp(`(?:query|q)=${RX_NUM},${RX_NUM}`, 'i'),
            new RegExp(`place\\/.*?\\/@${RX_NUM},${RX_NUM}`, 'i'),
            new RegExp(`ll=${RX_NUM},${RX_NUM}`, 'i'),
            new RegExp(`@${RX_NUM},${RX_NUM}`, 'i')
        ];


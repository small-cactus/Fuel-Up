const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { create, act } = require('react-test-renderer');
const load = require('./helpers/loadComponent.cjs');
global.IS_REACT_ACT_ENVIRONMENT = true;

function loadCarousel(dimensions) {
    return load('src/screens/cluster-lab/StationCardCarousel.js', {
        'react-native': { View: 'View', ScrollView: 'ScrollView', FlatList: 'FlatList', StyleSheet: { create: x => x },
            useWindowDimensions: () => dimensions },
        'expo-modules-core': { requireNativeViewManager: () => 'NativePages' },
        '../../components/native/GlassActionButton': 'GlassActionButton',
        './StationPriceCard': 'StationPriceCard',
        './useStationDriveTime': () => null,
        './stationCardModel': { pageFromOffset: () => 0 },
    }).default;
}

test('Home waits for the real SwiftUI card height before publishing the camera inset', async () => {
    const Carousel = loadCarousel({ width: 440, height: 956, fontScale: 1 });
    const heights = [];
    let view;
    await act(async () => { view = create(React.createElement(Carousel, {
        stations: [{ id: 'one' }], selectedId: 'one', active: false, bottom: 46,
        onHeight: height => heights.push(height), overview: true,
    })); });
    const layout = height => ({ nativeEvent: { layout: { height } } });
    const containers = () => view.root.findAllByType('View');
    await act(async () => {
        containers()[0].props.onLayout(layout(326)); // provisional 230 + 52 + 44
        containers()[1].props.onLayout(layout(52));
    });
    assert.deepEqual(heights, [], 'Provisional layout must not drive initial zoom');
    await act(async () => {
        const card = view.root.findByType('FlatList').props.renderItem({ item: { id: 'one' }, index: 0 });
        card.props.children.props.onMeasure('one', layout(198));
    });
    assert.deepEqual(heights, [], 'Old outer layout must not race the new card measurement');
    await act(async () => containers()[0].props.onLayout(layout(294)));
    assert.deepEqual(heights, [340]);
    await act(async () => view.unmount());
});

test('an oversized station card scrolls within its page and leaves the map usable', async () => {
    const Carousel = loadCarousel({ width: 375, height: 667, fontScale: 3.12 });
    const station = { id: 'one' };
    const heights = [];
    let view;
    await act(async () => { view = create(React.createElement(Carousel, {
        stations: [station], active: false, bottom: 50, topInset: 20, themeColors: { background: 'white' },
        onHeight: height => heights.push(height),
    })); });
    const layout = height => ({ nativeEvent: { layout: { height } } });
    const list = () => view.root.findByType('FlatList');
    const scroller = () => list().props.renderItem({ item: station, index: 0 }).props.children;
    await act(async () => {
        view.root.findAllByType('View')[1].props.onLayout(layout(60));
        scroller().props.children.props.onMeasure(station.id, layout(940));
    });
    const height = list().props.style.height;
    assert.equal(scroller().type, 'ScrollView');
    assert.equal(scroller().props.style.height, height);
    assert.ok(height > 200 && 667 - 20 - 50 - 60 - 44 - height >= 140);
    await act(async () => view.root.findAllByType('View')[0].props.onLayout(layout(height + 60 + 44)));
    assert.deepEqual(heights, [height + 60 + 44 + 50]);
    await act(async () => view.unmount());
});
